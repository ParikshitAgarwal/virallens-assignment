import { Router } from "express";
import { z } from "zod";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { askSchema, type ChatMessage, type ConversationDetail, type ConversationSummary } from "@app/shared";
import { db } from "../db/client";
import { conversations, documents, documentVersions, messageCitations, messages } from "../db/schema";
import { HttpError } from "../errors";
import { currentUserId } from "../auth/middleware";
import { retrieve } from "../answer/retrieve";
import { generateAnswer, type Answer, type Citation } from "../answer/generate";

// Every query here reaches `conversations` and filters by the signed-in user's id.
// Someone else's conversation is reported as 404.

const idParam = z.uuid();
const notFound = () => new HttpError(404, "not_found", "Conversation not found");

export const NOT_FOUND_TEXT = "I couldn't find an answer to that in your documents.";
const PASSAGES_TEXT = {
  rate_limited:
    "The answer service has reached its free-tier limit for now. These passages from your documents best match your question:",
  llm_unavailable:
    "Answers can't be written right now. These passages from your documents best match your question:",
};

type ConversationRow = typeof conversations.$inferSelect;
type MessageRow = typeof messages.$inferSelect;

function toSummary(c: ConversationRow): ConversationSummary {
  return {
    id: c.id,
    title: c.title,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

async function findOwnConversation(userId: string, rawId: unknown): Promise<ConversationRow> {
  const id = idParam.safeParse(rawId);
  if (!id.success) throw notFound();
  const [row] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, id.data), eq(conversations.userId, userId)));
  if (!row) throw notFound();
  return row;
}

/** Messages with their citations. Callers pass ids of messages they already scoped to the user. */
async function toChatMessages(rows: MessageRow[]): Promise<ChatMessage[]> {
  const ids = rows.map((m) => m.id);
  const cites = ids.length
    ? await db
        .select({
          messageId: messageCitations.messageId,
          position: messageCitations.position,
          documentId: messageCitations.documentId,
          versionId: messageCitations.versionId,
          documentTitle: documents.title,
          versionNumber: documentVersions.versionNumber,
          pageStart: messageCitations.pageStart,
          pageEnd: messageCitations.pageEnd,
          quote: messageCitations.quote,
        })
        .from(messageCitations)
        .innerJoin(documentVersions, eq(documentVersions.id, messageCitations.versionId))
        .innerJoin(documents, eq(documents.id, messageCitations.documentId))
        .where(inArray(messageCitations.messageId, ids))
        .orderBy(asc(messageCitations.position))
    : [];

  return rows.map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    redacted: m.redactedAt !== null,
    citations: cites.filter((c) => c.messageId === m.id).map(({ messageId: _, ...c }) => c),
    createdAt: m.createdAt.toISOString(),
  }));
}

function answerText(answer: Answer): string {
  if (answer.kind === "answered") return answer.text;
  if (answer.kind === "passages") return PASSAGES_TEXT[answer.reason];
  return NOT_FOUND_TEXT;
}

export const conversationsRouter = Router();

conversationsRouter.get("/", async (req, res) => {
  const rows = await db
    .select()
    .from(conversations)
    .where(eq(conversations.userId, currentUserId(req)))
    .orderBy(desc(conversations.updatedAt))
    .limit(100);
  res.json({ conversations: rows.map(toSummary) });
});

conversationsRouter.post("/", async (req, res) => {
  const [row] = await db
    .insert(conversations)
    .values({ userId: currentUserId(req) })
    .returning();
  res.status(201).json({ conversation: toSummary(row!) });
});

conversationsRouter.get("/:id", async (req, res) => {
  const conversation = await findOwnConversation(currentUserId(req), req.params.id);
  const rows = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversation.id))
    .orderBy(asc(messages.createdAt));
  const detail: ConversationDetail = { ...toSummary(conversation), messages: await toChatMessages(rows) };
  res.json({ conversation: detail });
});

/**
 * Ask a question: save it, find sources, write and check the answer, save the answer.
 * Each question is answered on its own; earlier messages are not sent to the LLM.
 */
conversationsRouter.post("/:id/messages", async (req, res) => {
  const userId = currentUserId(req);
  const conversation = await findOwnConversation(userId, req.params.id);
  const { content, documentIds } = askSchema.parse(req.body);

  const [question] = await db
    .insert(messages)
    .values({ conversationId: conversation.id, role: "user", content })
    .returning();
  await db.update(conversations).set({ updatedAt: new Date() }).where(eq(conversations.id, conversation.id));
  // The first question names the conversation.
  await db
    .update(conversations)
    .set({ title: content.slice(0, 80) })
    .where(and(eq(conversations.id, conversation.id), isNull(conversations.title)));

  const { sources } = await retrieve(userId, content, { documentIds });
  let answer = await generateAnswer(content, sources);

  const reply = await db.transaction(async (tx) => {
    let citations: Citation[] = answer.kind === "not_found" ? [] : answer.citations;

    // A cited document may have been deleted while we were answering. Lock the cited versions
    // (through the user's documents) so a delete can't slip in before this commits, and drop
    // citations that no longer exist. An answer that loses a citation is not shown at all.
    if (citations.length > 0) {
      const versionIds = [...new Set(citations.map((c) => c.versionId))];
      const alive = await tx
        .select({ id: documentVersions.id })
        .from(documentVersions)
        .innerJoin(documents, eq(documents.id, documentVersions.documentId))
        .where(and(inArray(documentVersions.id, versionIds), eq(documents.userId, userId)))
        .for("share");
      const aliveIds = new Set(alive.map((v) => v.id));
      if (citations.some((c) => !aliveIds.has(c.versionId))) {
        answer = { kind: "not_found" };
        citations = [];
      }
    }

    const [saved] = await tx
      .insert(messages)
      .values({ conversationId: conversation.id, role: "assistant", content: answerText(answer) })
      .returning();
    if (citations.length > 0) {
      await tx.insert(messageCitations).values(
        citations.map((c) => ({
          messageId: saved!.id,
          position: c.position,
          documentId: c.documentId,
          versionId: c.versionId,
          pageStart: c.pageStart,
          pageEnd: c.pageEnd,
          quote: c.quote,
        })),
      );
    }
    await tx
      .update(conversations)
      .set({ updatedAt: new Date() })
      .where(eq(conversations.id, conversation.id));
    return saved!;
  });

  const [questionMessage, replyMessage] = await toChatMessages([question!, reply]);
  res.status(201).json({ question: questionMessage, answer: replyMessage });
});

conversationsRouter.delete("/:id", async (req, res) => {
  const userId = currentUserId(req);
  const id = idParam.safeParse(req.params.id);
  if (!id.success) throw notFound();
  // Cascades to its messages and their citations.
  const deleted = await db
    .delete(conversations)
    .where(and(eq(conversations.id, id.data), eq(conversations.userId, userId)))
    .returning({ id: conversations.id });
  if (deleted.length === 0) throw notFound();
  res.status(204).end();
});
