import { Box, Text } from "ink";

/**
 * Ready-made lines, drawn.
 *
 * Every line here came out of `ui-kit` already coloured and already wrapped, so
 * this component formats nothing. That is the whole arrangement (§8.1): the CLI
 * writes those lines to stdout, the TUI puts each in a `<Text>`, and neither
 * can drift from the other because neither decides what a line looks like.
 */

export interface MessageListProps {
  readonly lines: readonly string[];
}

export function MessageList({ lines }: MessageListProps) {
  return (
    <Box flexDirection="column">
      {lines.map((line, index) => (
        // A blank line has to carry a space: an empty `<Text>` collapses, and
        // the paragraph breaks the markdown renderer puts in would vanish.
        <Text key={index}>{line === "" ? " " : line}</Text>
      ))}
    </Box>
  );
}
