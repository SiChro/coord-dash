---
name: Containers and deployment
about: Docker, pipelines and infrastructure as code
group: Running things
---
# Containers and deployment

Where it runs: <environments and their purpose>. How a change gets there: <the pipeline in one sentence>.

## Commands
A command still in <angle brackets> is not filled in yet. Look it up in the project the first time you need it, run it once, and write the exact command here.

- Check: `<lint and validate>`
- Build: `<build image>`
- Try it here: `<docker compose up>`
- Show what a change would do: `<terraform plan or similar>`

## Images
- Fixed versions for everything, never `latest`. Small base images, several stages, only what is needed at run time in the last one.
- Run as an ordinary user. No keys in the image, in layers or in build arguments.
- Each service has a health check, limits for memory and processor, and logs to standard output.
- Copy the list of dependencies and install them before you copy the code, so that builds stay fast.

## Infrastructure
- Everything is in this repository. What was changed by hand gets written down here or undone.
- Look at the plan line by line before anything is applied. "Destroy" or "replace" on something with data means: stop and ask.
- Every change can be taken back. Say how before you make it.
- Environments differ only in their values, not in their files.

## Pipelines
- Quick checks first. A step that fails stops everything after it.
- Actions and images from others are pinned to an exact version. Jobs get only the rights they need.

## Limits
- Ask first: applying anything outside this computer, new cloud resources (say what they cost per month), permissions, DNS, certificates.
- Never: deploy to production by yourself, print a secret, loosen a rule for everybody to get one thing running.

## Done means
Checks pass, the image was built and started here, its health check is green, and the report contains the plan, the cost, and the way back.
