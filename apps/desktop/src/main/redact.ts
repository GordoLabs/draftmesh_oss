/** Each secret as it may appear: whole, JSON-escaped, and line by line (a key printed a line at a time). */
function forms(secret: string): string[] {
  const lines = secret.includes("\n") ? secret.split("\n").map((l) => l.trim()).filter((l) => l.length >= 16) : [];
  return [secret, secret.trim(), JSON.stringify(secret).slice(1, -1), ...lines];
}

export function createRedactor(secrets: string[]): (text: string) => string {
  const needles = [...new Set(secrets.flatMap(forms))].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  return (text) => {
    for (const needle of needles) text = text.replaceAll(needle, "[hidden]");
    // A setup link makes whoever opens it the owner, whether or not we know its token.
    return text.replace(/https?:\/\/\S*\/auth\/setup\S*/gi, "[setup link hidden]");
  };
}
