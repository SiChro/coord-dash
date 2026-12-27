---
name: Library or open-source package
about: Code that others install and build on
group: Software
---
# Library

What it does in one sentence: <describe it>. Supported versions: <languages and platforms>.

## Commands
A command still in <angle brackets> is not filled in yet. Look it up in the project the first time you need it, run it once, and write the exact command here.

- Set up: `<install>`
- Test: `<test>`; on all supported versions: `<test matrix>`
- Style and types: `<lint and type check>`
- Build the package: `<build>`

## The public interface is a promise
- Public is everything a user can import or call. Keep it small; new helpers stay private.
- Versions follow semantic versioning. Removing or changing something public is a breaking change: ask first, and mark it as outdated for one release before.
- Error messages say what was wrong, which value was given, and what is expected.
- No surprises on import: no network, no output, no changes to global settings.
- Every dependency is a burden for all users. Prefer none.

## Documentation
- Every public function has a short description, its parameters, what it returns, and an example that runs.
- Each change a user can notice gets a line in the changelog, written for users.
- When behaviour changes, the README changes in the same commit.

## Tests
- Test through the public interface. Include empty, very large and wrong values.
- For each reported issue, first a test that shows it, then the repair.

## Contributions
- One topic per commit, with a message that says why. Check the licence of anything you copy, and name the source.

## Limits
- Ask first: new dependencies, dropping a supported version, a new public function.
- Never: publish a release, push tags, or close issues without being told to.

## Done means
Tests pass on all supported versions, the documentation examples run, the changelog has its line, and the report says whether this is a patch, minor or major change.
