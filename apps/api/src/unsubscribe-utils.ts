export function oneClickUnsubscribeHeaders(apiOrigin: string, token: string) {
  const origin = apiOrigin.replace(/\/+$/, "");
  return {
    "List-Unsubscribe": `<${origin}/api/unsubscribe/${token}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}
