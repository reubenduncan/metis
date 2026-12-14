const {createArxivRequestTable} = require("../arxiv-request-schema.cjs");

exports.up = db => createArxivRequestTable(db, "metis_arxiv_requests");
exports.down = db => db.schema.dropTableIfExists("metis_arxiv_requests");
