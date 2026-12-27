---
schema: "kit/1.0"
slug: "risky-remote-change"
title: "Risky change on a remote machine nobody can reach: arm a dead-man's switch first, test one step at a time"
summary: "Before any experiment on a remote box that could hang it (USB re-plug, driver unbind/reload, network or firewall change, kernel module, bootloader, BIOS flash), find out whether a human can reach its power, arm a timer that reboots it unless cancelled, and run the test one step at a time. If neither a human nor a working watchdog exists, do not run it."
version: "1.0.1"
owner: "globalcaos"
license: "MIT"
category: "operations"
subdivision: "work"
tags:
  [
    "jetson",
    "ssh",
    "usb re-plug",
    "unbind",
    "modprobe",
    "reload driver",
    "hung machine",
    "watchdog",
    "dead man switch",
    "remote experiment",
    "no physical access",
    "we are at home",
    "reboot if it hangs",
    "bios",
    "fwupd",
    "flashback",
    "usb-c",
    "typec",
    "data_role",
    "ucsi",
    "role swap",
    "port controller",
    "box up but a part dead",
  ]
created: "2026-10-06"
---

# Risky change on a remote machine

**What it is for:** a test on a box in a lab never leaves it dead with nobody able to power-cycle it, and never
leaves one part of a live box dead without its owner knowing what it needs.
**Derived from:** to diagnose a lab board's touchscreen, the agent re-plugged its USB controller in software
(`authorized` 0/1, 8 tries in a loop). Try 1 worked; during try 2 the board dropped off the network and was
still dead 5+ minutes later. The owner was at home and nobody was at the lab. The lesson: a stall was a
known risk, so a temporary watchdog should have been armed before the first try.
**What would change it:** a remote power switch (smart plug / PDU / BMC) on every lab box, which makes step 1
trivial.

## Steps

0. **Is the box frozen?** A unit being imaged for a customer, or one the owner said not to touch, is out of
   bounds. If the box is in that state, stop. Untested work moves to another unit.
   0b. **Is a person using it?** A shared box may have a human at the screen or on a remote-desktop session.
   Before a reboot or a driver change, and again right before the step:
   `ssh <box> 'who; pgrep -a -i anydesk; loginctl list-sessions'`. A live graphical or remote session that is not
   yours = do not reboot: wait for it to end, or report it as the blocker.
1. **Who can power it?** Answer before touching anything: is someone on site now, or is there a remote power
   switch? If neither, say so in one line and either choose a test that cannot hang the box (read-only, or a
   single driver unbind/bind, not a bus reset) or stop and ask. Assume nobody is on site
   outside office hours.
   **BIOS / firmware flash is not a remote experiment.** A mid-write hang bricks the board. `fwupd` listing
   System Firmware as updatable is not a go: LVFS may have no file. Stop and send someone to the desk (the
   board's own flash tool, or a FlashBack button only where the board's spec lists one).
2. **Check what the box can do alone.**
   `ssh <box> 'systemctl show -p RuntimeWatchdogUSec -p RebootWatchdogUSec; ls /dev/watchdog*; cat /proc/sys/kernel/panic /proc/sys/kernel/softlockup_panic /proc/sys/kernel/hung_task_panic'`.
   Jetsons have a hardware watchdog (Tegra186 WDT) but systemd only feeds it if `RuntimeWatchdogSec` is set; a
   hang where userspace still runs (network driver gone, USB wedged) is NOT caught by it. Report what it can and
   cannot catch.
3. **Arm the dead-man's switch** in an independent unit that outlives the SSH session, with a short fuse (2-3
   minutes for one step):
   `sudo systemd-run --unit=deadman --on-active=180 /bin/sh -c 'echo 1 > /proc/sys/kernel/sysrq; echo b > /proc/sysrq-trigger'`
   (`echo b` reboots at once without syncing disks: use it only when nothing is writing; otherwise
   `systemctl reboot --force --force`). It fires only if nobody cancels it. If the kernel itself hangs
   completely, a userspace timer cannot fire either: that case needs the hardware watchdog from step 2
   (`RuntimeWatchdogSec=30`), so arm that too when it is off, and say it was changed.
4. **One step per call, never a loop.** Run the single risky action, then in the SAME command wait for proof of
   life (`ping`, then `ssh <box> true`) and read the kernel log for the step. **Proof of life includes the part
   you touched:** read it before the step and read it the same way after (its status query, its sysfs node). A
   box can answer while that part no longer does, and the switch from step 3 does not catch that. If the read
   fails after the step, stop writing to that part. Do not reload its driver on top: the reload can fail to start
   and take the working parts on the same driver with it. Go to step 7.
5. **Cancel the switch only after the box answers after the step:** `sudo systemctl stop deadman.timer`. If it
   does not answer, do nothing more: the timer reboots it; wait for the reboot (3 minutes), then read
   `journalctl -k -b -1` for what killed it.
6. **Undo what you armed:** remove any `RuntimeWatchdogSec` change you made, delete the unit, and report the
   final state of the box. **The near end too:** any network setting changed on your own machine to reach a
   device (a profile set to `link-local`/`manual`, a fixed IP, a static route) goes back in the same task. Write
   the old value down before changing it, restore it, and show `nmcli -t -f ipv4.method connection show <name>`.
7. **If it hangs anyway, or the box answers and the part you touched does not:** say so in the first line of the
   reply, name the box and what it needs (a power cycle, a re-plug, a restart, by whom), and write it down.

## Failures overcome

- **A desktop's USB-C controller (owner at the machine; a hub gave no picture):** the box never hung, so no step
  caught it. A role-swap request (`echo host > /sys/class/typec/port2/data_role`) answered "Communication error
  on send", and after it every command to that connector failed. The read before and after, in the same script,
  showed that within 2 seconds. A reload of the controller's driver (`ucsi_acpi`, unbind then bind) then failed
  to start ("PPM init failed") and removed all three USB-C ports from `/sys/class/typec`, including the two that
  still answered. Later reloads changed nothing for 9 minutes. The controller answered again only when the hub
  detached and attached, 12 minutes after the write. Steps 4 and 7 now cover a box that stays up while one part
  stops answering.
- **The same controller a week later:** the sysfs path was off limits, so the role request went in through
  debugfs (a raw UCSI command). Same error, and that port then refused every command through a restart, a BIOS
  flash and a hub re-attach; charging through the hub stopped. A ban on one path to a part is a ban on the
  request, whatever the path. A setting written to a controller is read back and restored in the same step.
- **A laptop network profile left behind:** the laptop's wired profile was switched to link-local to reach a
  device by direct cable and never put back to DHCP. On site the next day the port got no address, the only
  other links sat behind an SSL-inspecting firewall, and the VPN was unusable for a morning. Step 6 now covers
  the near end of the cable.
- **A request to update a BIOS remotely:** fwupd listed System Firmware as updatable; LVFS had no file. A Linux
  flash on a crashing desktop is a brick with no remote power. Step 1 now names BIOS flash as not a remote
  experiment.
- **The original case:** an 8-try USB re-plug loop on a live board with nobody at the lab; the board hung on
  try 2 and needed a physical power cycle. No switch was armed and the watchdog state was never read.
- **The system watchdog did not help:** it was on (`RuntimeWatchdogSec=2min`, `/dev/watchdog`) and still did not
  reboot the hung board for over two hours; it only catches a hang where systemd stops running. A userspace
  timer (the `deadman` unit, 180 s) is the guard for hangs where the network or USB dies but userspace lives.
- **An empty capture reported as a finding:** two recordings (`od`, `libinput debug-events` redirected to a file
  and ended by `timeout`) lost their buffered output, and "0 events" was reported. Before trusting an empty
  capture, prove the recorder can write: line-buffer it (`stdbuf -oL`, or a script that flushes each line), check
  it logs a heartbeat or a known event, and never read `0 lines` from a buffered process that was killed. Also:
  `pkill -f <pattern>` inside `sh -c` matches its own command line and kills the session.
- **A udev rule that hid the working device:** the first rule hid the node named "Stylus" and promoted the
  "touchpad" node, chosen from node names and libinput's labels. A raw kernel log showed every touch arrived on
  the Stylus node. Measure which node carries the data BEFORE writing a rule that reclassifies or hides devices;
  names and tags describe what the kernel guesses, not where the data flows.
- **A driver fix with reboot on a shared workstation:** the brief said to wait for automated jobs only; nothing
  said to look for a person using the machine. Step 0b added.

## Done when

The box answers after the last step, every part touched answers the read it answered before the step (or its
owner knows what it needs), no `deadman` unit is left running, any watchdog setting changed for the test is back
as it was, and every network profile changed to reach the device shows its old method again.
