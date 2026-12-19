// WebAI 登入判斷（v0.50.105）：頁面還沒載入 ≠ 未登入。
// 只有明確登入牆網址才交接；空網址/未 ready 先等載入重試；
// 近期成功登入過就直接送（原生 ask 撞牆會 handoff，不會誤送）。
export interface SiteLoginInfo { url?: string; ready?: boolean; loggedIn?: boolean; loginWall?: boolean }
export type LoginAction = 'proceed' | 'wait-retry' | 'handoff';
export function isLoginWallUrl(url: string): boolean {
  const u=(url||'').toLowerCase();
  return u.includes('accounts.google.com/signin')||u.includes('accounts.google.com/v3/signin')
    ||u.includes('auth.openai.com')||u.includes('/auth/login')||u.includes('login.microsoftonline.com');
}
export function decideLoginAction(info: SiteLoginInfo|undefined, lastKnownLoggedInAt: number, now: number, attempt: number): LoginAction {
  if (!info) return attempt<4?'wait-retry':'proceed';
  if (info.loginWall || isLoginWallUrl(info.url||'')) return 'handoff';
  if (info.loggedIn) return 'proceed';
  const url=(info.url||'').trim();
  if (!url || url==='null' || !info.ready) return attempt<4?'wait-retry':'proceed';
  if (lastKnownLoggedInAt>0 && now-lastKnownLoggedInAt<7*86400000) return 'proceed';
  return attempt<2?'wait-retry':'handoff';
}
