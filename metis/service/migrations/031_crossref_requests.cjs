const {createCrossrefRequestTable} = require("../crossref-request-schema.cjs");

exports.up = db => createCrossrefRequestTable(db, "metis_crossref_requests");
exports.down = db => db.schema.dropTableIfExists("metis_crossref_requests");
