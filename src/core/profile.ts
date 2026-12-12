/**
 * Plain-language descriptions of models and harnesses, so an agent can tell
 * who a peer is even when it has never heard of the peer's model.
 */

/** Model families by id prefix, and who makes them. */
const MAKERS: [RegExp, string][] = [
  [/^claude/, 'Anthropic'],
  [/^(gpt|o\d|codex)/, 'OpenAI'],
  [/^(gemini|gemma)/, 'Google'],
  [/^glm/, 'Z.ai'],
  [/^kimi/, 'Moonshot AI'],
  [/^grok/, 'xAI'],
  [/^deepseek/, 'DeepSeek'],
  [/^qwen/, 'Alibaba'],
  [/^(mistral|codestral|devstral|magistral)/, 'Mistral'],
  [/^llama/, 'Meta'],
  [/^minimax/, 'MiniMax'],
];

/** Who makes a model, from its normalised id; null when the family is unknown. */
export function modelMaker(model: string | null): string | null {
  if (!model) return null;
  return MAKERS.find(([re]) => re.test(model))?.[1] ?? null;
}

/** "gpt-6-astra (OpenAI)", or just the id when the maker is unknown. */
export function describeModel(model: string | null): string {
  if (!model) return 'unknown model';
  const maker = modelMaker(model);
  return maker ? `${model} (${maker})` : model;
}

const HARNESSES: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex CLI',
  opencode: 'OpenCode',
  dsh: 'DeepSeek Harness',
  pi: 'Pi',
  antigravity: 'Antigravity',
  gravity: 'Gravity',
};

/** Gravity has its own UI and restart steps but uses Antigravity deliveries. */
export function displayHarness(s: { harness: string; session_id: string }): string {
  return s.harness === 'antigravity' && s.session_id.startsWith('agy:gravity-') ? 'gravity' : s.harness;
}

/** The harness's product name: "codex" -> "Codex CLI". */
export function harnessName(harness: string): string {
  return HARNESSES[harness] ?? harness;
}
