/**
 * CSS selector for the field that receives the username on autofill. The
 * content script fills the first match, so there is deliberately no bare
 * input[type="text"] fallback: that would put the username into whatever
 * text box comes first on the page, such as a search field that logs input.
 */
export const USERNAME_SELECTOR = [
  'input[type="email"]',
  'input[type="text"][autocomplete="username"]',
  'input[type="text"][name*="user" i]',
  'input[type="text"][name*="email" i]',
  'input[type="text"][id*="user" i]',
  'input[type="text"][id*="email" i]',
].join(', ');
