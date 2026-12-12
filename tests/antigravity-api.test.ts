import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agentApi } from '../src/antigravity/delivery.ts';

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: run,
}));

const workspace = join(process.cwd(), 'project with spaces');
const uri = pathToFileURL(workspace).href;
const env = { ANTIGRAVITY_LS_ADDRESS: 'test-only', ANTIGRAVITY_AGENTAPI_EXE: join(process.cwd(), 'language_server.exe') };

// The shape returned by the Windows agentapi helper. promisify uses the final
// callback argument and expects its stdout result as part of an object.
function respond(response: unknown) {
  run.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(null, { stdout: JSON.stringify({ response }) }));
}

describe('Antigravity helper contract', () => {
  beforeEach(() => { run.mockReset(); });

  it('checks the root conversation and file URI before allowing a workspace', async () => {
    const api = agentApi(env);
    const metadata = { workspaceUris: [uri], rootConversationId: 'one', parentConversationId: '', subagentSpec: null };
    for (const [overrides, expected] of [
      [{}, true],
      [{ rootConversationId: 'other' }, false],
      [{ parentConversationId: 'other' }, false],
      [{ subagentSpec: {} }, false],
      [{ workspaceUris: ['https://example.org', uri + '/other'] }, false],
      [{ workspaceUris: undefined, workspaces: [{ workspaceFolderAbsoluteUri: uri }] }, true],
    ] as const) {
      respond({ conversationMetadata: { metadata: { ...metadata, ...overrides } } });
      expect(await api.matches('one', workspace)).toBe(expected);
    }
    expect(run.mock.calls[0][1]).toEqual(['agentapi', 'get-conversation-metadata', 'one']);
  });

  it('sends a single literal notification argument and requires the intended recipient in the reply', async () => {
    const api = agentApi(env);
    const text = '<board-notification>\n[board] @neon "ping" & ready\n</board-notification>';
    respond({ sendMessage: { recipientId: 'one' } });
    await api.send('one', text);
    expect(run.mock.calls[0][0]).toBe(env.ANTIGRAVITY_AGENTAPI_EXE);
    expect(run.mock.calls[0][1]).toEqual(['agentapi', 'send-message', 'one', text]);
    expect(run.mock.calls[0][2].shell).toBeFalsy();
    respond({ sendMessage: { recipientId: 'other' } });
    await expect(api.send('one', text)).rejects.toThrow(/confirm the recipient/);
    respond({});
    await expect(api.send('one', text)).rejects.toThrow(/confirm the recipient/);
    await expect(api.send('--as-user', text)).rejects.toThrow(/Invalid/);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('keeps runtime errors private and invokes standalone agentapi without an extra subcommand', async () => {
    const api = agentApi({ ...env, ANTIGRAVITY_AGENTAPI_EXE: join(process.cwd(), 'agentapi') });
    run.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(new Error('private diagnostic')));
    await expect(api.send('one', 'notice')).rejects.toThrow(/^Antigravity agentapi send-message failed\.$/);
    expect(run.mock.calls[0][1]).toEqual(['send-message', 'one', 'notice']);
  });
});
