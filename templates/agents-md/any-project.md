---
name: Any software project
about: A solid start when nothing else fits
group: Software
---
# Working in this project

One sentence on what this is and who uses it: <describe it>

## Commands
A command still in <angle brackets> is not filled in yet. Look it up in the project the first time you need it, run it once, and write the exact command here.

- Set up: `<install>`
- Run: `<start>`
- Test everything: `<test>`
- Test one file: `<test one file>`
- Check style and types: `<lint and type check>`

## How to work
- Read the code around a change before you write. Follow its style and reuse what is there.
- Do what was asked, no more. If you notice something else worth fixing, mention it at the end.
- Work in small steps that each leave the project working.
- If the request can be read in two ways that lead to different results, ask. Otherwise choose the simpler one and say so.
- If the same attempt has failed twice, stop, write down what you know, and try a different approach.

## Tests
- Every new behaviour and every repaired mistake gets a test that fails without the change.
- Run the test of the file you are working on often, and all tests before you say you are done.
- Never delete, skip or loosen a test to make it pass. If a test is wrong, say why and ask.

## Limits
- Ask first: new dependencies, changes to stored data or public interfaces, deleting files you did not create.
- Never: commit passwords or keys, rewrite the history, push or publish without being told to.

## Done means
1. The request works, tried for real and not only by reading the code.
2. All tests and checks pass; you name the commands you ran.
3. Your report says what changed, what you did not check, and what is still open.
