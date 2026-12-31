/** A zero-width space: invisible to a reader, and enough to stop GitHub acting on a word. */
const BREAK = "\u200B";

/**
 * Text from a Worker, made safe to post without a Gate: it notifies nobody, refers to no other
 * repository and closes nothing. It reads the same.
 */
export function neutralise(text: string, repository: string): string {
  const own = repository.replaceAll(".", "\\.");
  // Links to this repository stay; `redirect.github.com` links open but leave no back-reference.
  const otherRepo = new RegExp(
    `(?<![\\w.-])(?:www\\.)?github\\\\?\\.com(?=[/:])(?!(?::\\d+)?/${own}(?![\\w.-]))`,
    "gi",
  );
  return (
    sendable(text)
      // No raw HTML: tags and comments can hide or split any of what follows.
      .replace(/<(?=[A-Za-z!/?])/g, `<${BREAK}`)
      // No character references: `&#64;name` is a mention too.
      .replace(/&(?=#?[A-Za-z0-9]+;)/g, `&${BREAK}`)
      .replace(/@(?=[A-Za-z0-9])/g, `@${BREAK}`)
      // `owner/repo#1` and `owner#1`, not a plain `#1`.
      .replace(/(?<=[\w.-])#(?=\d)/g, `#${BREAK}`)
      // Every closing keyword, so that no markup between it and a number matters.
      .replace(
        /(?<![A-Za-z0-9])(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)(?![A-Za-z0-9])/gi,
        (word) => `${word[0]}${BREAK}${word.slice(1)}`,
      )
      .replace(otherRepo, "redirect.github.com")
  );
}

/** Without what GitHub refuses to store: NUL and half of a surrogate pair. */
const sendable = (text: string) => text.toWellFormed().replaceAll("\0", "");

/**
 * The same for a commit message, which is no Markdown: it breaks references and mentions and
 * nothing else, so that a message without them keeps every byte.
 */
export function neutraliseCommit(message: string): string {
  return (
    message
      // `#1`, `owner/repo#1`, `GH-1`. Not `&#64;`, which is no reference.
      .replace(/(?<!&)#(?=\d)/g, `#${BREAK}`)
      .replace(/(?<![A-Za-z0-9])(gh-)(?=\d)/gi, `$1${BREAK}`)
      // The address of an issue or a pull request of any repository.
      .replace(
        /github(?=\.com(?::\d+)?\/[\w.-]+\/[\w.-]+\/(?:issues|pull|discussions)\/\d)/gi,
        `$&${BREAK}`,
      )
      // A mention does not start right after a letter or digit, as the `@` of an address does.
      .replace(/(?<![A-Za-z0-9_])@(?=[A-Za-z0-9])/g, `@${BREAK}`)
      .replace(/<!-- maromflow(?=:)/g, `$&${BREAK}`)
  );
}
