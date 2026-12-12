const PREVIEW_LIMIT = 4000;

export function previewOracleResponse(response: string): string {
  if (response.length <= PREVIEW_LIMIT) return response;
  const last = response.charCodeAt(PREVIEW_LIMIT - 1);
  const next = response.charCodeAt(PREVIEW_LIMIT);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return response.slice(0, splitsPair ? PREVIEW_LIMIT - 1 : PREVIEW_LIMIT);
}
