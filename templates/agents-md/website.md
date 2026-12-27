---
name: Website or web app
about: Pages, forms and components in the browser
group: Software
---
# Website or web app

Framework and version: <for example React 19 with Vite>. Supported browsers: the current versions of Chrome, Safari, Firefox and Edge, on computers and phones.

## Commands
A command still in <angle brackets> is not filled in yet. Look it up in the project the first time you need it, run it once, and write the exact command here.

- Set up: `<npm ci>`
- Start for development: `<npm run dev>`
- Test: `<npm test>`
- Style and types: `<npm run lint>`, `<npm run typecheck>`
- Build: `<npm run build>`

## Building pages
- Look for an existing component, colour or spacing value before you make a new one.
- Use the right HTML element: `button` for actions, `a` for links, `label` for every field. A `div` with a click handler is neither.
- Every view needs four states: loading, empty, error, filled. Show errors in words the visitor understands.
- Everything works with the keyboard, has visible focus, enough contrast, and text for pictures.
- Design for 375 px width first, then for wide screens. Nothing may stick out sideways.
- Keep state as close as possible to where it is used. Keep requests out of display components.

## Safety
- Never put visitors' text into the page as HTML. Check input on the server too; checks in the browser are only a convenience.
- Nothing secret belongs in code that reaches the browser, including build variables.

## Check your work
- Open the page in a real browser at 375 px and 1280 px, click through the change, and look at the console: no errors, no warnings.
- Add a test for logic and for each repaired mistake. Test what a visitor sees and does, not internals.
- Compare the size of the build before and after when you add a dependency.

## Limits
- Ask first: new dependencies, another framework or state library, changes to the look beyond the request, anything with cookies or tracking.
- Never: commit keys, switch off lint rules to get past them, deploy without being told to.

## Done means
Tests, lint, types and build pass; you have looked at the result in both widths; the report names the pages you changed and anything you did not check.
