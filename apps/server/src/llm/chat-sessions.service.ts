import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../database/database.module";
import type { LlmChatMessage } from "@openreel/plugin-sdk";

/** Persisted chat threads for the server-driven creation agent. */
@Injectable()
export class ChatSessionsService {
  constructor(private readonly db: DatabaseService) {}

  async createSession(title = "New chat", projectId?: string): Promise<{ id: string }> {
    const id = crypto.randomUUID();
    const now = this.db.now();
    await this.db.run("INSERT INTO chat_sessions (id, title, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", [
      id,
      title,
      projectId ?? null,
      now,
      now,
    ]);
    return { id };
  }

  async listSessions(): Promise<Array<{ id: string; title: string; updatedAt: string }>> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT id, title, updated_at FROM chat_sessions ORDER BY updated_at DESC LIMIT 100",
    );
    return rows.map((r) => ({ id: String(r.id), title: String(r.title), updatedAt: String(r.updated_at) }));
  }

  async messages(sessionId: string): Promise<Array<LlmChatMessage & { id: string; createdAt: string }>> {
    // Latest 50 in insertion order, then flipped for chronological display.
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT id, role, content, created_at
       FROM chat_messages
       WHERE session_id = ? AND meta IS NULL AND role IN ('user', 'assistant')
       ORDER BY created_at DESC, seq DESC LIMIT 50`,
      [sessionId],
    );
    return rows.reverse().map((r) => ({
      id: String(r.id),
      role: String(r.role) as "user" | "assistant",
      content: String(r.content),
      createdAt: String(r.created_at),
    }));
  }

  async append(sessionId: string, role: "user" | "assistant", content: string, meta?: unknown): Promise<void> {
    await this.db.run("INSERT INTO chat_messages (id, session_id, role, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
      crypto.randomUUID(),
      sessionId,
      role,
      content,
      meta ? JSON.stringify(meta) : null,
      this.db.now(),
    ]);
    await this.db.run("UPDATE chat_sessions SET updated_at = ? WHERE id = ?", [this.db.now(), sessionId]);
  }
}
