# paperclip plugin (kittu-connector-paperclip): a Kittu job becomes an issue in a Paperclip company, assigned to its coordinator agent, which routes it to the right agent. The Paperclip project
# is per route (the `route` line's project=), not a setting here. The values below are set by the Kittu instance in its connector/instance/<connector-name>.conf (in this
# template they are REPLACE_ placeholders; the render refuses one left). A value left unset on a machine means the kind is not offered there.
# The Paperclip server's public origin (https, no path), e.g. https://paperclip.example.com
PAPERCLIP_URL=REPLACE_PAPERCLIP_URL
# The company the connector files issues in (its id, a UUID; not secret). One connector serves one company: another company needs another connector name.
PAPERCLIP_COMPANY_ID=REPLACE_COMPANY_ID
# The coordinator agent each new issue is assigned to (its id, a UUID; not secret).
PAPERCLIP_ASSIGNEE_AGENT_ID=REPLACE_ASSIGNEE_AGENT_ID
# The board API key the connector acts as (a secret): never its value, only a 1Password reference to it (op://<vault>/<item>/<field>; Kittu requires vault Kittu). Make the key in Paperclip with no
# expiry (expiresAt null); a board key belongs to the user, so connectors of several companies on one Paperclip can share it.
PAPERCLIP_TOKEN=op://REPLACE_VAULT/REPLACE_ITEM/REPLACE_FIELD
