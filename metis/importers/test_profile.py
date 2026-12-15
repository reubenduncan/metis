"""Create a disposable Zotero profile fixture using the pinned upstream DDL."""
from base64 import b64decode
from pathlib import Path
import re
import sqlite3
import sys


def create_fixture(path):
    schema = (Path(__file__).resolve().parents[2] / "resource/schema/userdata.sql").read_text()
    with sqlite3.connect(path) as db:
        for table in ["libraries", "groups", "items", "itemTypesCombined", "deletedItems", "fieldsCombined",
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


def add_standalone(path):
    with sqlite3.connect(path) as db:
        db.execute("""INSERT INTO items(itemID,itemTypeID,libraryID,key) VALUES
                   (30,3,1,'SOLO0001'),(31,2,1,'SOLOPDF1'),(32,4,1,'SOLOMARK'),
                   (33,2,1,'SOLOIMG1'),(34,3,1,'GONE0001'),(35,2,1,'GONEPDF1'),
                   (36,3,1,'KEEPNOTE')""")
        db.execute("""INSERT INTO itemAttachments(itemID,parentItemID,linkMode,path,contentType) VALUES
                   (31,NULL,0,'storage:Standalone.pdf','application/pdf'),
                   (33,30,4,'storage:image.png','image/png'),
                   (35,NULL,0,'storage:Deleted.pdf','application/pdf')""")
        db.execute("INSERT INTO deletedItems(itemID) VALUES(34),(35)")
        db.execute("INSERT INTO collectionItems VALUES(2,30,0),(2,31,1)")
        db.execute("INSERT INTO itemTags VALUES(30,1,0),(31,2,1)")
        db.executemany("INSERT INTO itemNotes VALUES(?,NULL,?,?)", [
            (30, '<h1>Étude &amp; notes</h1><script>hidden()</script><p>À vérifier.</p>'
                 '<img data-attachment-key="SOLOIMG1">', None),
            (31, "<p>Legacy attachment note</p>", "Margin notes"),
            (34, "<p>Deleted source</p>", "Deleted note"),
            (36, "<p>Original before local editing</p>", "Existing shared note"),
        ])
        db.execute("""INSERT INTO itemAnnotations(itemID,parentItemID,type,text,comment,pageLabel,sortIndex,position,isExternal)
                   VALUES(32,31,1,'Standalone source text','Page evidence','3','00000|000001|00000',?,1)""",
                   ('{"pageIndex":0,"rects":[[2,3,12,16]]}',))
    storage = path.parent / "storage"
    pdf = (storage / "FILE0001" / "example.pdf").read_bytes()
    (storage / "SOLOPDF1").mkdir()
    (storage / "SOLOPDF1" / "Standalone.pdf").write_bytes(pdf + b"\n% Standalone source\n")
    (storage / "SOLOIMG1").mkdir()
    image = b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQp8AAAAASUVORK5CYII=")
    (storage / "SOLOIMG1" / "image.png").write_bytes(image)


if __name__ == "__main__":
    create_fixture(sys.argv[1])
    if sys.argv[2:] == ["--standalone"]:
        add_standalone(Path(sys.argv[1]))
    if sys.argv[2:] == ["--group"]:
        with sqlite3.connect(sys.argv[1]) as db:
            db.execute("INSERT INTO libraries(libraryID,type,editable,filesEditable) VALUES(7,'group',1,1)")
            db.execute("INSERT INTO groups(groupID,libraryID,name,description,version) VALUES(82571,7,'Collaborators','',1)")
            db.execute("UPDATE items SET libraryID=7 WHERE libraryID=1")
            db.execute("UPDATE collections SET libraryID=7 WHERE libraryID=1")
    if sys.argv[2:] == ["--linked"]:
        path = Path(sys.argv[1])
        attachments = {
            "ABS00001": r"d:\Lab\Papers\Windows.pdf",
            "REL00001": "attachments:boxes/relative.pdf",
            "MAC00001": "/OldMac/Papers/Apple.pdf",
            "LATE0001": "attachments:incoming/later.pdf",
            "LINK0001": "attachments:portal/outside.pdf",
            "ESC00001": "attachments:../outside.pdf",
            "ESC00002": r"D:\Lab\Papers\..\outside.pdf",
            "OUT00001": str(path.parent / "outside.pdf"),
        }
        with sqlite3.connect(path) as db:
            for item, (key, location) in enumerate(attachments.items(), 10):
                db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key) VALUES(?,2,1,?)", (item, key))
                db.execute("""INSERT INTO itemAttachments(itemID,parentItemID,linkMode,path,contentType)
                           VALUES(?,1,2,?,'application/pdf')""", (item, location))
            db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key) VALUES(25,4,1,'MARK0002'),(26,4,1,'MARK0003')")
            db.execute("""INSERT INTO itemAnnotations(itemID,parentItemID,type,text,comment,pageLabel,sortIndex,position,isExternal)
                       VALUES(25,10,1,'Windows file evidence','Keep this highlight','1','00000|000001|00000',?,0)""",
                       ('{"pageIndex":0,"rects":[[1,2,10,15]]}',))
            db.execute("""INSERT INTO itemAnnotations(itemID,parentItemID,type,comment,pageLabel,sortIndex,position,isExternal)
                       VALUES(26,13,2,'Source note on a late file','1','00000|000002|00000',?,0)""",
                       ('{"pageIndex":0,"rects":[[5,6,10,15]]}',))
