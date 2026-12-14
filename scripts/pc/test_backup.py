"""Isolated restore checks; all fixtures live in TemporaryDirectory."""
import io, json, pathlib, sqlite3, tarfile, tempfile, unittest
from backup import check_database, digest, verify_restore

class RestoreTests(unittest.TestCase):
    def fixture(self, root):
        stage=root/'fixture';stage.mkdir();(stage/'objects').mkdir();(stage/'config').mkdir()
        with sqlite3.connect(stage/'nexplay.db') as db:
            db.executescript('CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE servers(id TEXT PRIMARY KEY,owner TEXT REFERENCES users(id)); INSERT INTO users VALUES ("u"); INSERT INTO servers VALUES ("s","u");')
        (stage/'objects'/'blob').write_bytes(b'fixture attachment')
        (stage/'config'/'sample').write_text('fixture only')
        (stage/'objects.json').write_text(json.dumps([{'key':'example','file':'blob','size':18,'sha256':digest(stage/'objects'/'blob')}]))
        files={str(p.relative_to(stage)):digest(p) for p in (stage/'nexplay.db',stage/'objects.json',stage/'config'/'sample')}
        (stage/'manifest.json').write_text(json.dumps({'counts':check_database(stage/'nexplay.db'),'files':files,'objects':1}))
        return stage

    def archive(self, root, stage):
        archive=root/'fixture.tar.gz'
        with tarfile.open(archive,'w:gz') as bundle:
            for item in stage.iterdir(): bundle.add(item,arcname=item.name)
        destination=root/'restored';destination.mkdir()
        return archive,destination

    def test_restore_checks_database_and_objects(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=pathlib.Path(temporary);stage=self.fixture(root)
            archive,destination=self.archive(root,stage)
            self.assertEqual(verify_restore(archive,destination)['counts'],{'users':1,'servers':1})

    def test_changed_object_is_not_accepted(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=pathlib.Path(temporary);stage=self.fixture(root)
            (stage/'objects'/'blob').write_bytes(b'broken')
            archive,destination=self.archive(root,stage)
            with self.assertRaises(RuntimeError): verify_restore(archive,destination)

    def test_path_outside_destination_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=pathlib.Path(temporary);archive=root/'bad.tar.gz';destination=root/'restore';destination.mkdir()
            with tarfile.open(archive,'w:gz') as bundle:
                entry=tarfile.TarInfo('../escape');entry.size=1;bundle.addfile(entry,io.BytesIO(b'x'))
            with self.assertRaises(RuntimeError): verify_restore(archive,destination)
            self.assertFalse((root/'escape').exists())

    def test_live_database_is_read_without_changing_it(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=pathlib.Path(temporary);stage=self.fixture(root);source=stage/'nexplay.db';before=digest(source)
            with sqlite3.connect(source.as_uri()+'?mode=ro',uri=True) as live,sqlite3.connect(root/'snapshot.db') as snapshot:
                live.backup(snapshot,pages=1)
            self.assertEqual(digest(source),before)
            self.assertEqual(check_database(root/'snapshot.db'),check_database(source))

if __name__=='__main__': unittest.main()
