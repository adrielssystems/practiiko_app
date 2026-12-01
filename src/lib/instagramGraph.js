/**
 * Resuelve la URL base de Meta Graph API y el identificador de cuenta de Instagram
 * según el tipo de token configurado en INSTAGRAM_PAGE_ACCESS_TOKEN.
 * - Tokens "IG..." (Instagram Login, 60 días) -> graph.instagram.com/v21.0 + "me"
 * - Tokens SUAT / Page (sin caducidad) -> graph.facebook.com/v21.0 + IG Business ID
 */
export function getInstagramGraphConfig(token, explicitIgId = null) {
  const cleanToken = (token || "").trim();
  const isIgLoginToken = cleanToken.startsWith("IG");
  const baseUrl = isIgLoginToken
    ? "https://graph.instagram.com/v21.0"
    : "https://graph.facebook.com/v21.0";

  const hasExplicitId = explicitIgId && explicitIgId !== "me";
  const accountId = isIgLoginToken
    ? (hasExplicitId ? explicitIgId : "me")
    : (hasExplicitId ? explicitIgId : (process.env.INSTAGRAM_BUSINESS_ID || "17841476847155023"));

  return { baseUrl, accountId, isIgLoginToken };
}
