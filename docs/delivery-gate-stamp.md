# Delivery requires a passing builder gate

The builder-side product gate records the Git tree hash of the working tree in `.git/trio-gate-pass` when it passes. Starting another builder-side run removes the previous stamp. Trio refuses to open a delivery unless the current tree hash matches that stamp. A refusal returns to the builder as feedback in the same session; it is not a gate rejection. Refusals are bounded to three returns to the builder.

Trio's own evaluation runs the gate without creating or changing the builder's stamp.

The builder has a shell and could write `.git/trio-gate-pass` itself. This is acceptable because Trio's own gate still runs after the builder finishes, so a forged stamp only turns into a normal rejection. Trio does not add anti-forgery protection to this stamp.
