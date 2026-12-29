// Test the complete field before pagination, clipping or display formatting.
// Keep this on the display side. Do not rewrite messages, drafts or requests.
export const privacyNote='已遮蔽 · 请在手机核对';

export function lensSensitive(raw:string,partial=false){
  const text=raw.replace(/[！-～]/gu,c=>String.fromCharCode(c.charCodeAt(0)-0xfee0))
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu,'');
  const joined=text.replace(/(\d{4}-\d{2}-\d{2})\s+(?=\d{1,2}:\d{2})/gu,'$1T').replace(/\s+/gu,'');
  // Treat the whole field as private, including continuation lines. Secret
  // formats are not predictable once a user starts dictating a labelled value.
  if(/密码|口令|验证码|动态码|校验码|配对码|密钥|秘钥|令牌|授权码|恢复码|助记词|私钥|身份证号|手机号|银行卡号/u.test(joined))return true;
  if(/\b(?:bearer|password|passwd|pwd|otp|totp|pin|secret|authorization|token|passphrase|passcode|credentials?)\b|(?:access|refresh|id)[ _-]?token|(?:private|api|secret)[ _-]?key|(?:one[ -]?time|pairing|verification|security)[ -]?code|authorization:\s*basic/iu.test(text))return true;
  if(/(?:bearer|password|apikey|token|otp|secret|pin|pwd|auth)[=:]|wss?:\/\/|\/\/[^/\s:@]+:[^/\s@]+@/iu.test(joined))return true;
  if(/\bsk-/u.test(text)||/(?:github_pat_|gh[pousr]_|xox[baprs]-|eyJ[A-Za-z0-9_-]{4}|AKIA[A-Z0-9]{4})/u.test(joined))return true;
  if(/[^\s@]@[^\s@]/u.test(joined))return true;
  // Cover spaced and hyphenated phone, card, identity and verification numbers.
  const numbers=joined.replace(/[-‐‑–—]/gu,'');
  if(/[0-9零〇一二两三四五六七八九幺]{6}/u.test(joined) || /\d{9}/u.test(numbers))return true;
  if(/^(?:(?:Codex|你|摘要|草稿)[·:])?\d{4,5}$/iu.test(joined))return true;
  if(/[a-z0-9_+/-]{24}/iu.test(text.replace(/[\r\n]+[ \t]*/gu,'')))return true;
  return partial && (/@|[0-9零〇一二两三四五六七八九幺]{4}/u.test(numbers) || /[a-z0-9_+/-]{16}/iu.test(text));
}

// cleanReading flattens line breaks and removes markup. Check both forms, but
// skip public URL paths that will be discarded before display.
export function restrictedReading(raw:string,clean:string){
  return lensSensitive(clean) || (clean!==raw && lensSensitive(raw.replace(/https?:\/\/\S+/giu,'')));
}

export function lensCopy(raw:string){
  return lensSensitive(raw)?privacyNote:raw;
}
