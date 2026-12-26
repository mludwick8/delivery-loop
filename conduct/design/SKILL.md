---
name: delivery-loop-design
description: Generic design framework for every Delivery Loop install. The engine owns the check. The install names the token file and the catalog.
---

# Design framework

Delivery loop owns this framework. An install plugs in its own product and UI design. The engine does not name a product color, a widget library, or a client repo.

## What the install names

In `delivery-loop.yaml` `design.repos`, each UI repo names:

- `check` — the command the work order Validation must include
- `checkName` — the check run on the pull request head
- `tokenFile` — the file that owns the visual tokens
- `catalog` — the file that lists source roots, allowed owner paths, forbidden patterns, and the baseline

The catalog is install data. The checker is this package.

## What the check does

`delivery-loop design-check --catalog <file>` reads the catalog, reads the token file, and scans the named sources. It fails when a source repeats a token color as a raw literal, uses a forbidden pattern, or redeclares a primitive outside its owner file. A hit listed in the baseline does not fail. A missing catalog, token file, or baseline fails.

## Which source to use

A provided design is the source for every place it covers. Follow that design for those places. The tool that holds the design does not matter.

Where no design is provided, or the provided design does not cover the place being changed, the install's primitives are the source. Compose the token file and the catalog. Do not invent a second visual language for that place.

A look the primitives do not have is added once to the token owner, then used. The design check still runs. A failure is fixed in that owner, and the same check runs again until that check itself passes. A skipped or swallowed result is not a pass.

## What the loop does

A provided design on the ticket is named as **Design source:**. The loop requires that name when the provided design is a figma.com frame. The design check still runs either way. Proof reads the design check result on the same commit. Retry records a design failure under the design layer.
