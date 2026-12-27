---
name: Older code base
about: Careful changes where little is documented
group: Software
---
# Older code base

It has users who rely on how it behaves today, including on some of its oddities.

## Commands
A command still in <angle brackets> is not filled in yet. Look it up in the project the first time you need it, run it once, and write the exact command here.

- Set up: `<install>`
- Run: `<start>`
- Test: `<test>`

## Before a change
1. Find where the behaviour comes from: search for the text or function, and read its callers.
2. Look at the history of those lines (`git log -L` or `git blame`): strange code often has a reason.
3. If there is no test, first write one that records what the code does today.
4. Say in two or three sentences what you will change and what could break.

## The change
- As small as possible. No clean-up, renaming or reformatting in the same change: it hides what matters.
- Follow the style of the file, even if you would do it differently today.
- Put a new path next to the old one rather than rewriting a function that many others use.
- When you remove something, prove that nothing uses it: search the code, settings, scripts and templates.

## What you learn
- Write surprising facts down below, one line each, with the file. The next session starts there.

### Known traps
- <none yet>

## Limits
- Ask first: upgrading a dependency, changing stored data, touching more than about ten files.
- Never: a rewrite nobody asked for, or changing a test's expectation without saying so.

## Done means
The new test and all old ones pass, you tried the changed path for real, and the report says what else uses the changed code and how you checked it.
