const { require: load } = module;
const proc = module.require("node:process");
const again = module["require"]("node:child_process");
const main = require.main.require("node:vm");
module.exports = { load, proc, again, main };
