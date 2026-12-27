---
name: Python tool or script
about: Command-line tools, automation, small services
group: Software
---
# Python tool

Python version: <for example 3.13>. Packages are managed with: <uv, pip or poetry>.

## Commands
A command still in <angle brackets> is not filled in yet. Look it up in the project the first time you need it, run it once, and write the exact command here.

- Set up: `<uv sync>` or `<python3 -m venv .venv && .venv/bin/pip install -r requirements.txt>`
- Run: `<python -m tool --help>`
- Test: `<pytest>` or `<python3 -m unittest>`
- Style and types: `<ruff check . && ruff format --check .>`, `<mypy .>`

## Writing code
- Use the virtual environment of this project. Never install packages into the system's Python.
- Prefer the standard library. Add a package only if it saves real work, and ask first.
- Type hints on every public function. Small functions that take values and return values; reading and writing files happens at the edge.
- Use `pathlib` for paths and open text files with `encoding="utf-8"`.
- Catch only the errors you can handle. Never write a bare `except:`.

## Behaviour on the command line
- `--help` explains every option with an example. Results go to standard output, messages to standard error. The exit code is not 0 when something failed.
- Anything that deletes or overwrites has `--dry-run`. Write to a temporary file first, then rename it.
- An interrupted run can be started again without doing damage.

## Tests
- Test the logic without network and without the real files of the user; use temporary folders.
- For each repaired mistake, a test that fails without the repair.

## Limits
- Ask first: new packages, changes to the format of files people already have.
- Never: put keys into the code (read them from the environment), run the tool on real data to try it out.

## Done means
Tests and checks pass, you ran the tool once with an example and show its output, and the README matches the options.
