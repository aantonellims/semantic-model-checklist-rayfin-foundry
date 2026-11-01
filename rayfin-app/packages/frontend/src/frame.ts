/** Whether this page is shown inside another page, as it is when Fabric embeds the app. */
export function inFrame(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    // Reading `top` across origins can throw, which only happens inside a frame.
    return true;
  }
}
