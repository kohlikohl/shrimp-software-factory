import { styleText } from 'node:util';

export const heading = (text: string) => styleText(['bold', 'cyan'], text, { stream: process.stdout });
export const success = (text: string) => styleText('green', text, { stream: process.stdout });
export const warning = (text: string) => styleText('yellow', text, { stream: process.stdout });

/** Keep the explanation readable; emphasize the failure and the actions separately. */
export function formatError(message: string): string {
  const paint = (style: Parameters<typeof styleText>[0], text: string) => styleText(style, text, { stream: process.stderr });
  const [title, ...lines] = message.split('\n');
  return [
    paint(['bold', 'red'], '✖ Unable to continue'),
    `  ${title}`,
    ...lines.map(line => {
      if (line === 'Missing requirements:') return paint(['bold', 'yellow'], 'What needs attention');
      if (line === 'To fix:') return paint(['bold', 'cyan'], 'How to fix');
      if (line === 'Then retry:') return paint(['bold', 'green'], 'Resume setup');
      if (line.trimStart().startsWith('• ')) return paint('yellow', line);
      if (/^\s+https?:\/\//.test(line)) return paint(['cyan', 'underline'], line);
      if (line.trim() === 'shrimp init') return paint(['bold', 'cyan'], line);
      if (line.startsWith('These settings require manual changes')) return paint('dim', line);
      return line;
    }),
  ].join('\n');
}
