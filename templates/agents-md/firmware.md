---
name: Firmware and electronics
about: Microcontrollers, sensors and boards
group: Software
---
# Firmware

Board and chip: <for example ESP32-S3>. Framework: <for example ESP-IDF 5.5 or Zephyr>. Memory: <flash and RAM>.

## Commands
A command still in <angle brackets> is not filled in yet. Look it up in the project the first time you need it, run it once, and write the exact command here.

- Build: `<build>`
- Tests on this computer: `<host tests>`
- Flash: `<flash command and port>` (ask first)
- Watch the serial output: `<monitor>`

## Facts come from documents
- Pins, registers, voltages and timings come from the schematic and the data sheet, never from memory. Name the document and the page.
- The pin list is in <file>. If it is not there, start one from the schematic and let the person check it.
- If the schematic and the code disagree, stop and ask.

## Writing code
- In an interrupt: only the bare minimum, no waiting, no memory allocation, no printing.
- Every wait on hardware has a time limit and a way out. Check what every driver call returns.
- Avoid allocating memory after start. State sizes of buffers and stacks, and why.
- Shared data between tasks and interrupts is protected.
- Separate logic from hardware access, so that the logic is tested on this computer.
- Outputs are in a safe state after reset, on an error, and while updating.

## Limits
- Ask first, each time: flashing a device, erasing its memory, fuses or option bytes, anything that switches a motor, heater, relay or battery.
- Never: change a protective limit for current, temperature or voltage, or switch off the watchdog, to make something work.

## Done means
Builds without warnings, tests on this computer pass, flash and RAM use are stated before and after, and the report says exactly what still has to be tried on the real board, with the expected result for each step.
