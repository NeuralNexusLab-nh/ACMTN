"use strict";
const { randomBytes } = require("node:crypto");
const { onionIdentity } = require("../lib/onion");
const seed = randomBytes(32).toString("base64");
const { hostname } = onionIdentity(seed);
const prefix = process.argv.includes("--website") ? "NEUTRON_WEBSITE_ONION" : "NEUTRON_ONION";
process.stdout.write(`${prefix}_SEED=${seed}\n\nOnion address: http://${hostname}/\n`);
