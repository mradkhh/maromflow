/**
 * Text that leaves the machine as the owner approved it. What a terminal hides or acts on is taken
 * out when the text comes in, so that what a Gate shows is what is sent.
 */
export function clean(text: string): string {
  return (
    text
      .toWellFormed()
      .replace(/\r\n?|[\u2028\u2029]/g, "\n")
      .replaceAll("\t", "    ")
      // Controls, bidi and zero-width characters, and whatever else shows as nothing.
      .replace(/(?!\n)[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
      .split("\n")
      // Not a regular expression: one would take very long on a long run of spaces.
      .map((line) => line.trimEnd())
      .join("\n")
      .replace(/^\n+|(?<!\n)\n+$/g, "")
  );
}
