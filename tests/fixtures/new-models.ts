// Child process for the handles.json race test: registers sessions for several
// models the board hasn't seen, as fast as possible, from its own process.
import { Board, resolveRoom } from '../../src/core/index.ts';

const [dir, prefix, count] = process.argv.slice(2);
const board = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
for (let i = 0; i < Number(count); i++) {
  board.registerSession({ sessionId: `${prefix}-${i}`, harness: 'codex', model: `${prefix}model${i}-1`, mcpPid: process.pid, state: 'idle' });
}
board.close();
