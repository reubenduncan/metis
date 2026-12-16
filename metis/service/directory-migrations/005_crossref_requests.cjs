const {createCrossrefRequestTable} = require("../crossref-request-schema.cjs");

exports.up = db => createCrossrefRequestTable(db, "metis_hosted_crossref_requests");
exports.down = db => db.schema.dropTableIfExists("metis_hosted_crossref_requests");
