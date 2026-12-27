---
name: Server or home lab
about: Looking after a running machine without surprises
group: Running things
---
# Looking after a server

This machine is in use. Being careful is more important than being fast.

## What runs here
- System: <name and version>
- Important services and what they are for: <list>
- Backups: <what, where to, when>
- Must never be stopped without asking: <list>

## Order of work
1. Look: only commands that read (`systemctl status`, `journalctl`, `df -h`, `ss -ltn`, `docker ps`). Say what you found.
2. Plan: each command you want to run, what it changes, and how to undo it.
3. Wait for an OK, unless the person has already asked for exactly this change.
4. Copy every file you will edit, with the date in its name, next to the original.
5. Change one thing at a time and check it before the next.
6. Check from the user's side that the service works, and read its log for a few minutes.

## Rules
- Test a configuration before you load it (`nginx -t`, `sshd -t`, `docker compose config`).
- Before you touch the network, the firewall or SSH: keep a second connection open and have a way back that works without the network.
- Restart a single service, not the machine. Avoid times when backups run.
- Install from the system's packages or the maker's official source. Read a script before you run it.
- Pin versions, and write down which one ran before.

## Limits
- Ask first, each time: anything with `sudo`, restarts, updates, opening a port, deleting data, volumes or snapshots.
- Never: switch off the firewall or backups, make a service public, use `chmod 777`, print passwords or keys, delete with a path that contains a variable you have not checked.

## Write it down
- Add each change to `CHANGES.md`: date, what, why, how to undo it.

## Done means
The service works, seen from another device; the log is quiet; the change and the way back are written down.
