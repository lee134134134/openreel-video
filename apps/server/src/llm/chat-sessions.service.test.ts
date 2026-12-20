import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatSessionsService } from "./chat-sessions.service";
import type { DatabaseService } from "../database/database.module";
import { createTestDatabase } from "../database/testing";

describe("ChatSessionsService", () => {
  let db: DatabaseService;
  let service: ChatSessionsService;

  beforeEach(() => {
    db = createTestDatabase();
    service = new ChatSessionsService(db);
  });

  afterEach(async () => {
    await db.onModuleDestroy();
  });

  it("appends and lists only user/assistant messages without metadata", async () => {
    const { id } = await service.createSession("Editing");
    await service.append(id, "user", "first");
    await service.append(id, "assistant", "answer");
    await service.append(id, "assistant", "tool result", { type: "tool_result" });
    await db.run("INSERT INTO chat_messages (id, session_id, role, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
      "tool-message",
      id,
      "tool",
      "raw tool JSON",
      null,
      db.now(),
    ]);
    await service.append(id, "user", "second");

    expect((await service.messages(id)).map((message) => ({ role: message.role, content: message.content }))).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "second" },
    ]);
    expect(await service.listSessions()).toEqual([
      { id, title: "Editing", updatedAt: expect.any(String) },
    ]);
  });

  it("caps message history at the latest 50 in ascending order", async () => {
    const { id } = await service.createSession();
    for (let index = 0; index < 55; index++) {
      await service.append(id, index % 2 === 0 ? "user" : "assistant", `message-${index}`);
    }

    const messages = await service.messages(id);

    expect(messages).toHaveLength(50);
    expect(messages[0].content).toBe("message-5");
    expect(messages[49].content).toBe("message-54");
    expect(messages.map((message) => message.createdAt)).toEqual(
      [...messages.map((message) => message.createdAt)].sort(),
    );
  });

  it("persists sessions across service instances using the same storage", async () => {
    const { id } = await service.createSession("Persistent");
    await service.append(id, "user", "saved message");

    const reloaded = new ChatSessionsService(db);

    expect((await reloaded.listSessions())[0]).toMatchObject({ id, title: "Persistent" });
    expect(await reloaded.messages(id)).toHaveLength(1);
    expect((await reloaded.messages(id))[0]).toMatchObject({ role: "user", content: "saved message" });
  });
});
