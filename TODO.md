# TODO

- [ ] **Distribute a prebuilt Sandbox image.** Build and publish a version/digest-pinned Shrimp runtime image in CI to a supported public registry. Make `shrimp init` reference it so Cloudflare pulls it directly, without requiring local Docker or uploading the image from each user's machine. Retain local builds as a development option. Today, each account receives its own locally built/uploaded image; only layers already present in that account's registry are reused.

- [ ] **Prefix new GitHub App names with the owning user/account.** For example, `alice-shrimp-software-factory`; add a collision suffix if necessary. GitHub App names must be globally unique, including private Apps, so different accounts cannot all create an App named `shrimp-software-factory`. Create a separate private App for each owner/account rather than assuming it can be shared across accounts. Preserve existing App identities when resuming initialization.
