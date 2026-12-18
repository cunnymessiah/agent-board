import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import { type Board, BoardError, samePath } from '../core/index.ts';
import { AgyDelivery } from './delivery.ts';
import { agyModel, sessionId, validConversation } from './session.ts';
import { isBanned, syncRefused } from '../core/moderation.ts';

const turn = z.object({
  method: z.literal('agent-board/turn'),
  params: z.object({
    model: z.string().min(1).max(160),
    state: z.enum(['working', 'idle']),
    lastUserInputTime: z.string().max(64).optional(),
  }),
});

/**
 * Gravity dedicates one stdio connection to one top-level chat. Turn and
 * wake are private JSON-RPC methods, never tools the model can invoke.
 * Only the host can acknowledge a wake, after it queues the notification.
 */
export function gravityBridge(server: Server, getBoard: () => Promise<Board>, env: NodeJS.ProcessEnv, workspaceOf: () => string = () => process.cwd()) {
  const conversation = 'gravity-' + env.BOARD_GRAVITY_CONVERSATION;
  if (!validConversation(conversation) || !env.BOARD_AGY_ROOM_ID) throw new BoardError('Missing Gravity conversation or board ID.');
  const id = sessionId(conversation);
  let delivery: AgyDelivery | undefined;
  let timer: NodeJS.Timeout | undefined;
  let checking = false;
  async function tick() {
    if (checking || !delivery) return;
    checking = true;
    try {
      // The pipe is long-lived. Keep checking after a temporary failure.
      await delivery.tick();
    } catch { /* An unavailable board is retried on the next tick. */ }
    finally { checking = false; }
  }

  server.setRequestHandler(turn, async ({ params }) => {
    const b = await getBoard();
    // The project the board was opened from (MCP roots), not the process cwd:
    // the host may start this process anywhere, and each wake checks this path.
    const cwd = workspaceOf();
    const model = agyModel(params.model);
    // Record or clear before the transaction, so a rolled-back banned join still
    // keeps the refusal for subsequent board_join calls on this connection.
    syncRefused(b, id, model);
    const handle = b.tx(() => {
      const existing = b.session(id);
      if (existing && (existing.harness !== 'antigravity' || (existing.mcp_pid !== process.pid && b.isLive(existing)))) {
        throw new BoardError('Another client owns this Gravity conversation.');
      }
      const row = b.registerSession({
        sessionId: id, harness: 'antigravity', model, cwd, mcpPid: process.pid,
        state: params.state, handle: env.BOARD_AGENT,
      });
      const key = 'gravity-input:' + id;
      const time = params.lastUserInputTime;
      if (time && params.state === 'working' && time !== b.getMeta(key)) {
        b.setMeta(key, time);
        b.noteHumanPrompt();
      }
      return row.handle;
    });
    if (!delivery && !env.BOARD_NO_WAKER) {
      delivery = new AgyDelivery(b, {
        async matches(chat, workspace) {
          return chat === conversation && samePath(workspace, cwd) && (b.session(id)?.mcp_pid === process.pid || isBanned(b, id));
        },
        async send(chat, text) {
          if (chat !== conversation) throw new BoardError('Gravity recipient changed.');
          await server.request({
            method: 'agent-board/wake', params: { recipient: conversation, text },
          }, z.object({ recipient: z.literal(conversation) }), { timeout: 5000 });
        },
      }, conversation);
      timer = setInterval(() => void tick(), 1000).unref();
      void tick();
    }
    return { handle };
  });

  return {
    id,
    close() {
      clearInterval(timer);
      delivery?.close();
    },
  };
}
