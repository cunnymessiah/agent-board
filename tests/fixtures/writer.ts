// Child process for the concurrency test: posts N messages as one author,
// reading after each post, as fast as possible.
import { Board, resolveRoom } from '../../src/core/index.ts';

const [dir, author, count] = process.argv.slice(2);
const board = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }), { limits: { rateLimit: 10_000, loopLimit: 10_000 } });
const others = ['user', 'opus', 'astra'].filter((h) => h !== author);
for (let i = 0; i < Number(count); i++) {
  board.post({ author, body: `${author} ${i} @${others[i % others.length]}` });
  board.read(author, { limit: 5 });
}
board.close();
