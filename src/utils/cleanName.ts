/** Client-controlled names: strip control/format chars (bidi overrides, zero-width), cap at 100 code points, trim. */
export const cleanName = (s: string | null | undefined): string | null =>
  Array.from(s?.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "") ?? "").slice(0, 100).join("").trim() || null;
