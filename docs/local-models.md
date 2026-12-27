# Local models: choosing, fitting, tuning

This guide is read by the setup assistant before it advises on models. It is about model files in the
GGUF format with llama.cpp. Exact options: `llama-server --help` of the installed version.

## What limits a model

1. **Memory.** The weights (about the size of the file) and the *context memory* (KV cache, grows with
   the context) must fit. Fastest: everything in graphics memory. Leave about 1 GB per card free.
2. **Speed of the memory it runs from.** For every token written, a dense model reads all its weights.
   A layer in normal memory (RAM) costs 5 to 20 times as much time as one on the graphics card.
3. **Never from disk.** If a model doesn't fit into graphics memory plus free RAM, choose a smaller file.

## Dense or mixture of experts (MoE)

- `experts: 0` is a dense model: choose a file that fits the graphics memory completely, with the context.
- With experts, only a small part is used for each token. Names like `35B-A3B` mean 35 billion
  parameters, 3 billion active. The experts can stay in RAM while everything else is on the graphics
  card, and it is still fast. So on a machine with little graphics memory but enough RAM, a MoE
  model can be much larger (and better) than a dense one of the same speed.
- Therefore `fits: gpu+ram` is good for a MoE model, and slow for a dense one.

## Which file (quantisation)

| Name | Bits per weight, about | Use |
| --- | --- | --- |
| Q8_0 | 8.5 | practically no loss; only if there is plenty of room |
| Q6_K | 6.6 | very close to the original |
| Q5_K_M | 5.7 | good |
| Q4_K_M | 4.8 | the usual choice: small loss |
| IQ4_XS, Q4_K_S | 4.3 to 4.6 | a little smaller |
| Q3, IQ3 | 3 to 3.9 | noticeable loss: only if a much larger model fits that way |
| Q2, Q1 | below 3 | avoid |

- Take the largest file that fits well *with the wanted context*. A larger model at Q4 is usually better
  than a smaller one at Q8. For programming, prefer Q5 or Q6 if it still fits: mistakes in single
  characters matter there.
- `UD-` or "dynamic", "imatrix" files spend the bits where they matter; good at 4 bits and below.
- Files split in parts (`-00001-of-00003`) belong together; the tools here treat them as one.

## Files that belong to a model

- **vision** (`mmproj`): needed only to understand pictures. Costs memory. Leave it out for programming.
- **draft** (`mtp`, `draft`, `eagle`, `dflash`): makes writing faster by guessing several tokens ahead, which
  the model then checks. It doesn't change the answers' quality. Works best for text that is easy to predict,
  such as code. It costs some memory, so measure with it. Only a draft from the same repository, made for
  the same model, fits.

## Context

- The context holds everything: instructions, the conversation, files, and the answer. 1000 tokens are
  about 700 English words, or 80 to 100 lines of code.
- Chat 16k to 32k; programming 32k to 128k; long documents what the document needs.
- More context costs memory all the time, and reading a long text takes time. Don't choose the maximum
  just because the model supports it. Never above the model's `longestContext`.
- Storing the context memory with 8 bits (`q8_0`) halves it compared to `f16`, with hardly any loss.

## What `measure` tries

It starts the model with different settings, lets it read and write a text, and compares: layers on
the card or in RAM, how many layers' experts stay in RAM (`n-cpu-moe`), a cache on the card for the experts used most
(`moe-cache-mib`) and whether the processor helps with the rest (`moe-cache-cpu-share`), the batch size for reading
(`ubatch-size`), the draft. `use` decides what counts more: `coding` reads long inputs and writes
medium answers, `chat` reads little, `long` reads most. The result is what works best on this
machine now; other programs that use the graphics card change it.

What to expect: above 15 tokens written per second feels fluent, below 5 is only for work in the
background. For programming with an agent, reading speed matters as much: with 300 tokens per second a context
of 30,000 tokens takes 100 seconds the first time.

If nothing works or it is too slow, in this order: a smaller context; a smaller file of the same model; for a dense
model, a MoE model of similar quality; a smaller model.

## Choosing on Hugging Face

- Many downloads and likes, a recent date, and a known maker are good signs. A repository usually says which
  original it was made from.
- "Uncensored", "abliterated", "heretic" and "unchained" are names for versions that refuse less. Search with
  `uncensored`: it is the usual word, `unchained` finds little. They can be a
  little less capable than the original, and they check less what they say.
- For programming look for `coder`, `instruct` or a general recent model with tool use; a base model without
  `instruct` or `it` can't hold a conversation.
- Look at the licence if it is for work. `needsAccount: true` can't be downloaded here.
- Search with one to three words (`qwen3 coder`). If nothing is found, use fewer. Names in a wish may be
  approximate: search for the closest and say what you found.

## Afterwards

`offer_model` puts it into llama.cpp's list; chats can then use it. `create_model` makes a model of the
person's own from it, with a name and a system prompt, for example for programming. Settings for single chats
(temperature and so on) are in the workspace or on the Settings page under Local models. For programming a low
temperature (0.1 to 0.3) is usual.
