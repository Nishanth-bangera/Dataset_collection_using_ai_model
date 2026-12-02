import io
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from PIL import Image

from backend import vercel_api as api


class Query:
    def __init__(self, database, table):
        self.database = database
        self.table_name = table
        self.filters = {}
        self.action = "select"
        self.payload = None

    def select(self, _columns):
        self.action = "select"
        return self

    def update(self, payload):
        self.action = "update"
        self.payload = payload
        return self

    def insert(self, payload):
        self.action = "insert"
        self.payload = payload
        return self

    def eq(self, key, value):
        self.filters[key] = value
        return self

    def limit(self, _limit):
        return self

    def execute(self):
        rows = self.database.rows.setdefault(self.table_name, [])
        matches = [row for row in rows if all(row.get(key) == value for key, value in self.filters.items())]
        if self.action == "insert":
            rows.append(dict(self.payload))
            return type("Result", (), {"data": [rows[-1]]})()
        if self.action == "update":
            for row in matches:
                row.update(self.payload)
            return type("Result", (), {"data": matches})()
        return type("Result", (), {"data": matches})()


class Bucket:
    def __init__(self, database):
        self.database = database

    def list(self, folder):
        prefix = folder.rstrip("/") + "/"
        return [{"name": path[len(prefix):]} for path in self.database.objects if path.startswith(prefix)]

    def upload(self, path, content, _options=None):
        self.database.objects[path] = content

    def download(self, path):
        return self.database.objects[path]

    def remove(self, paths):
        for path in paths:
            self.database.objects.pop(path, None)

    def create_signed_upload_url(self, path, _options=None):
        return {"path": path, "token": "one-time-token"}


class Storage:
    def __init__(self, database):
        self.database = database

    def from_(self, _bucket):
        return Bucket(self.database)


class FakeDatabase:
    def __init__(self, students=None, objects=None):
        self.rows = {
            "students": list(students or []),
            "face_datasets": [],
        }
        self.objects = dict(objects or {})
        self.storage = Storage(self)

    def table(self, table_name):
        return Query(self, table_name)


def student_row(**overrides):
    row = {
        "name": "A Student",
        "usn": "4SNXX001",
        "email": "student@example.com",
        "mobile": "9876543210",
        "registration_status": "PENDING",
        "face_capture_count": 0,
        "face_registration_completed_at": None,
        "face_dataset_path": None,
    }
    row.update(overrides)
    return row


def jpeg_bytes():
    image = Image.new("RGB", (320, 320), color=(120, 130, 140))
    output = io.BytesIO()
    image.save(output, format="JPEG")
    return output.getvalue()


class FaceRegistrationApiTests(unittest.TestCase):
    def setUp(self):
        self.database = FakeDatabase()
        self.patcher = patch.object(api, "get_supabase", return_value=self.database)
        self.patcher.start()
        self.addCleanup(self.patcher.stop)

    def add_cloud_images(self, count):
        payload = jpeg_bytes()
        for index in range(1, count + 1):
            name = "image_" + str(index).zfill(3) + ".jpg"
            self.database.objects["4SNXX001/images/" + name] = payload

    def test_new_student_is_created_once_and_duplicates_resume_existing_record(self):
        request = api.Student(name="A Student", usn="4SNXX001", email="student@example.com", mobile="9876543210")
        with patch.object(api, "_ensure_student_details"):
            first = api.register_student(request)
            second = api.register_student(request)
        self.assertEqual(first["image_count"], 0)
        self.assertEqual(first["registration_status"], "PENDING")
        self.assertTrue(second["existing_student"])
        self.assertEqual(len(self.database.rows["students"]), 1)

    def test_existing_completion_counts_actual_45_cloud_images(self):
        self.database.rows["students"].append(student_row())
        self.add_cloud_images(45)
        with patch.object(api, "_ensure_student_details"), patch.object(api, "_validate_stored_image"):
            result = api.register_student(api.Student(
                name="A Student", usn="4SNXX001", email="student@example.com", mobile="9876543210"
            ))
        self.assertTrue(result["dataset_completed"])
        self.assertEqual(result["image_count"], 45)
        self.assertEqual(self.database.rows["students"][0]["registration_status"], "COMPLETED")

    def test_legacy_five_pose_files_are_migrated_and_preserved(self):
        self.database.rows["students"].append(student_row())
        payload = jpeg_bytes()
        for filename in api.LEGACY_POSE_FILENAMES:
            self.database.objects["4SNXX001/images/" + filename] = payload
        result = api._student_result(api._get_student("4SNXX001"), existing=True)
        self.assertEqual(result["image_count"], 5)
        self.assertTrue(all("4SNXX001/images/image_00" + str(index) + ".jpg" in self.database.objects for index in range(1, 6)))
        self.assertFalse(any("/images/" + name in self.database.objects for name in api.LEGACY_POSE_FILENAMES))

    def test_incomplete_datasets_resume_from_10_and_30_saved_images(self):
        for saved_count in (10, 30):
            with self.subTest(saved_count=saved_count):
                database = FakeDatabase(students=[student_row()])
                payload = jpeg_bytes()
                for index in range(1, saved_count + 1):
                    name = "image_" + str(index).zfill(3) + ".jpg"
                    database.objects["4SNXX001/images/" + name] = payload
                with patch.object(api, "get_supabase", return_value=database), patch.object(api, "_validate_stored_image"):
                    student = api._get_student("4SNXX001")
                    result = api._student_result(student, existing=True)
                self.assertFalse(result["dataset_completed"])
                self.assertEqual(result["image_count"], saved_count)
                self.assertEqual(database.rows["students"][0]["registration_status"], "IN_PROGRESS")

    def test_upload_url_is_scoped_and_does_not_allow_overwriting(self):
        self.database.rows["students"].append(student_row())
        request = api.CaptureImageRequest(filename="image_001.jpg", email="student@example.com", mobile="9876543210")
        result = api.create_capture_image_upload_url("4SNXX001", request)
        self.assertEqual(result["filename"], "image_001.jpg")
        self.database.objects["4SNXX001/images/image_001.jpg"] = jpeg_bytes()
        with self.assertRaises(HTTPException) as raised:
            api.create_capture_image_upload_url("4SNXX001", request)
        self.assertEqual(raised.exception.status_code, 409)

    def test_confirm_validates_image_and_updates_student_progress(self):
        self.database.rows["students"].append(student_row())
        self.database.objects["4SNXX001/images/image_001.jpg"] = jpeg_bytes()
        result = api.confirm_capture_image("4SNXX001", api.CaptureImageRequest(
            filename="image_001.jpg", email="student@example.com", mobile="9876543210"
        ))
        self.assertEqual(result["image_count"], 1)
        self.assertEqual(result["remaining"], 44)
        self.assertEqual(self.database.rows["students"][0]["registration_status"], "IN_PROGRESS")

    def test_status_resumes_from_twenty_verified_cloud_images(self):
        self.database.rows["students"].append(student_row(face_capture_count=10))
        self.add_cloud_images(20)
        with patch.object(api, "_validate_stored_image"):
            result = api.face_capture_status("4SNXX001", api.CaptureOwnerRequest(
                email="student@example.com", mobile="9876543210"
            ))
        self.assertEqual(result["image_count"], 20)
        self.assertEqual(result["remaining"], 25)
        self.assertEqual(result["registration_status"], "IN_PROGRESS")

    def test_invalid_jpeg_is_removed_and_never_counted(self):
        self.database.rows["students"].append(student_row())
        self.database.objects["4SNXX001/images/image_001.jpg"] = b"not an image"
        with self.assertRaises(HTTPException) as raised:
            api.confirm_capture_image("4SNXX001", api.CaptureImageRequest(
                filename="image_001.jpg", email="student@example.com", mobile="9876543210"
            ))
        self.assertEqual(raised.exception.status_code, 400)
        self.assertNotIn("4SNXX001/images/image_001.jpg", self.database.objects)
        self.assertEqual(self.database.rows["students"][0]["face_capture_count"], 0)

    def test_invalid_unconfirmed_image_cannot_be_skipped_to_complete_dataset(self):
        self.database.rows["students"].append(student_row())
        self.database.objects["4SNXX001/images/image_001.jpg"] = b"not a jpeg"
        with self.assertRaises(HTTPException) as raised:
            api.create_capture_image_upload_url("4SNXX001", api.CaptureImageRequest(
                filename="image_002.jpg", email="student@example.com", mobile="9876543210"
            ))
        self.assertEqual(raised.exception.status_code, 409)
        self.assertNotIn("4SNXX001/images/image_001.jpg", self.database.objects)
        self.assertEqual(self.database.rows["students"][0]["registration_status"], "PENDING")

    def test_other_students_cannot_get_capture_upload_urls(self):
        self.database.rows["students"].append(student_row())
        with self.assertRaises(HTTPException) as raised:
            api.create_capture_image_upload_url("4SNXX001", api.CaptureImageRequest(
                filename="image_001.jpg", email="other@example.com", mobile="9876543210"
            ))
        self.assertEqual(raised.exception.status_code, 403)


if __name__ == "__main__":
    unittest.main()
