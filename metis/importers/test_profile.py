"""Create a disposable Zotero profile fixture using the pinned upstream DDL."""
from pathlib import Path
import re
import sqlite3
import sys


def create_fixture(path):
    schema = (Path(__file__).resolve().parents[2] / "resource/schema/userdata.sql").read_text()
    with sqlite3.connect(path) as db:
        for table in ["libraries", "items", "itemTypesCombined", "deletedItems", "fieldsCombined",
                      "itemData", "itemDataValues", "itemCreators", "creators", "creatorTypes", "itemAttachments",
                      "collections", "deletedCollections", "collectionItems", "tags", "itemTags", "itemNotes", "itemAnnotations"]:
            statement = re.search(r"CREATE TABLE " + table + r"\s*\(.*?\);", schema, re.S)
            if not statement:
                raise ValueError("Expected upstream table " + table)
            db.execute(statement.group())
        db.execute("INSERT INTO libraries(libraryID,type,editable,filesEditable) VALUES(1,'user',1,1)")
        db.execute("INSERT INTO itemTypesCombined VALUES(1,'journalArticle',2,0),(2,'attachment',2,0),(3,'note',2,0),(4,'annotation',2,0)")
        db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key) VALUES(1,1,1,'ITEM0123'),(2,2,1,'FILE0001'),(3,2,1,'MISS0001'),(4,3,1,'NOTE0001'),(5,4,1,'MARK0001')")
        db.execute("""INSERT INTO itemAttachments(itemID,parentItemID,linkMode,path,contentType)
                   VALUES(2,1,0,'storage:example.pdf','application/pdf'),
                         (3,1,0,'storage:missing.pdf','application/pdf')""")
        folder = Path(path).parent / "storage" / "FILE0001"
        folder.mkdir(parents=True)
        fixture = Path(__file__).resolve().parents[2] / "test/tests/data/test.pdf"
        (folder / "example.pdf").write_bytes(fixture.read_bytes())
        db.execute("INSERT INTO fieldsCombined(fieldID,fieldName,custom) VALUES(1,'title',0),(2,'DOI',0)")
        db.execute("INSERT INTO itemDataValues(valueID,value) VALUES(1,'Études'),(2,'10.0000/fixture')")
        db.execute("INSERT INTO itemData VALUES(1,1,1),(1,2,2)")
        db.execute("INSERT INTO creators(creatorID,firstName,lastName,fieldMode) VALUES(1,'Ada','Li',0),(2,'','Équipe',1)")
        db.execute("INSERT INTO creatorTypes VALUES(1,'author')")
        db.execute("INSERT INTO itemCreators VALUES(1,2,1,0),(1,1,1,1)")
        db.execute("""INSERT INTO collections(collectionID,collectionName,parentCollectionID,libraryID,key)
                   VALUES(2,'Field sources',1,1,'CHILD001'),(1,'Research',NULL,1,'ROOT0001'),
                         (3,'Trashed',NULL,1,'TRASH001')""")
        db.execute("INSERT INTO deletedCollections(collectionID) VALUES(3)")
        db.execute("INSERT INTO collectionItems VALUES(2,1,0),(3,1,0)")
        db.execute("INSERT INTO tags(tagID,name) VALUES(1,'Géologie'),(2,'Field work')")
        db.execute("INSERT INTO itemTags VALUES(1,1,0),(1,2,1)")
        db.execute("INSERT INTO itemNotes VALUES(4,1,?,'Field journal')",
                   ("<p>First &amp; second</p><script>evil()</script><p>Conclusion</p>",))
        db.execute("""INSERT INTO itemAnnotations(itemID,parentItemID,type,text,comment,pageLabel,sortIndex,position,isExternal)
                   VALUES(5,2,1,'Selected passage','Field remark','1','00000|000001|00000',?,0)""",
                   ('{"pageIndex":0,"rects":[[1,2,10,15]]}',))


if __name__ == "__main__":
    create_fixture(sys.argv[1])
