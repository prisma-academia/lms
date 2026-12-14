import { z } from "zod";
import * as S from "./schemas";
import * as C from "./content";
import type { ApiScope } from "./scopes";
import { CourseCreateInput, ModuleCreateInput, ModulePatchInput, ReorderInput } from "@/lib/courses/service";
import {
  BankCreateInput,
  BankPatchInput,
  QuestionCreateInput,
  QuestionPatchInput,
  QuizCreateInput,
  QuizPatchInput,
  QuizQuestionsInput,
} from "@/lib/assessments/service";
import { FolderCreateInput, ItemPatchInput, TrackCreateInput, UploadCompleteInput, UploadCreateInput } from "@/lib/library/service";
import { ImportMediaFromUrlInput } from "@/lib/media/ingest";
import { ROUTE_MODULES } from "./route-modules";
import { ADMIN_NAMED_SCHEMAS, ADMIN_OPERATIONS } from "./operations-admin";
import { ANALYTICS_NAMED_SCHEMAS, ANALYTICS_OPERATIONS } from "./operations-analytics";

/**
 * The one list of Developer API operations. It feeds:
 *  - the OpenAPI document (./openapi.ts) and with it the in-app reference;
 *  - the MCP server (lib/mcp/server.ts): every operation is a tool named
 *    `name`, whose input is the path params + query + body, and whose call
 *    runs the same REST handler (resolved through ROUTE_MODULES).
 * Adding an endpoint = a route file + an entry here (+ the route map).
 */

export type Method = "get" | "post" | "put" | "patch" | "delete";

export type Operation = {
  /** Tool name for MCP; snake_case, unique. */
  name: string;
  method: Method;
  path: string;
  tag: string;
  summary: string;
  description?: string;
  scope: ApiScope | null;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** The `data` schema; `list: true` wraps it in an array with pagination meta. */
  response: z.ZodType;
  list?: boolean;
  status?: number;
  /** Safe to retry / no side effects (MCP readOnlyHint). Defaults to method === "get". */
  readOnly?: boolean;
  /** Removes data (MCP destructiveHint). Defaults to method === "delete". */
  destructive?: boolean;
};

const Deleted = z.object({ id: z.string(), deleted: z.boolean() });

const CORE_OPERATIONS: Operation[] = [
  { name: "get_api_key_info", method: "get", path: "/me", tag: "Key", summary: "This key, its scopes and academy", scope: null, response: S.Me },

  { name: "list_learners", method: "get", path: "/learners", tag: "Learners", summary: "List learners", scope: "learners:read", query: S.LearnerListQuery, response: S.Learner, list: true },
  { name: "create_learner", method: "post", path: "/learners", tag: "Learners", summary: "Create a learner", scope: "learners:write", body: S.LearnerCreate, response: S.Learner, status: 201, description: "No email is sent and no password is set. Sign the learner in with a login link, or they can use Forgot password." },
  { name: "get_learner", method: "get", path: "/learners/{id}", tag: "Learners", summary: "Get a learner", scope: "learners:read", response: S.Learner },
  { name: "update_learner", method: "patch", path: "/learners/{id}", tag: "Learners", summary: "Update a learner", scope: "learners:write", body: S.LearnerPatch, response: S.Learner },
  { name: "get_learner_by_external_id", method: "get", path: "/learners/by-external-id/{externalId}", tag: "Learners", summary: "Find a learner by your id", scope: "learners:read", response: S.Learner },
  { name: "upsert_learner_by_external_id", method: "put", path: "/learners/by-external-id/{externalId}", tag: "Learners", summary: "Create or update a learner by your id", scope: "learners:write", body: S.LearnerUpsert, response: S.Learner, description: "201 when created, 200 when updated. A learner who exists by email without an externalId is linked." },
  { name: "import_learners", method: "post", path: "/learners/bulk", tag: "Learners", summary: "Import up to 500 learners", scope: "learners:write", body: S.LearnerBulk, response: S.BulkResult },
  { name: "suspend_learner", method: "post", path: "/learners/{id}/suspend", tag: "Learners", summary: "Suspend a learner", scope: "learners:write", response: S.Learner, description: "Blocks sign-in and ends every session.", destructive: true },
  { name: "reactivate_learner", method: "post", path: "/learners/{id}/reactivate", tag: "Learners", summary: "Reactivate a learner", scope: "learners:write", response: S.Learner },
  { name: "create_learner_login_link", method: "post", path: "/learners/{id}/login-link", tag: "Learners", summary: "Mint a one-time sign-in link", scope: "learners:write", body: S.LoginLinkCreate, response: S.LoginLink, status: 201, description: "Redirect the learner's browser to `url` within its lifetime. Single use." },
  { name: "sign_out_learner", method: "post", path: "/learners/{id}/sign-out", tag: "Single sign-on", summary: "Sign a learner out everywhere", scope: "learners:write", response: S.SignOutResult, description: "Ends every academy session the learner has, e.g. when they log out of your portal. They can sign in again afterwards." },
  { name: "launch_learner_session", method: "post", path: "/sso/launch", tag: "Single sign-on", summary: "Create or update a learner, enrol them, and get a one-time sign-in URL", scope: "learners:write", body: S.SsoLaunch, response: S.SsoLaunchResult, status: 201, readOnly: false, description: "One call for portal sign-in: upserts the learner by externalId (an existing learner with the same email and no externalId is linked), enrols them on courseIds (needs enrollments:write), adds them to groupIds (needs groups:write), and returns a single-use URL. Redirect the browser to it. managedExternally defaults to true: the account becomes read-only for the learner in the academy." },

  { name: "list_groups", method: "get", path: "/groups", tag: "Groups", summary: "List groups", scope: "groups:read", query: S.GroupListQuery, response: S.Group, list: true },
  { name: "create_group", method: "post", path: "/groups", tag: "Groups", summary: "Create a group", scope: "groups:write", body: S.GroupCreate, response: S.Group, status: 201 },
  { name: "get_group", method: "get", path: "/groups/{id}", tag: "Groups", summary: "Get a group", scope: "groups:read", response: S.Group },
  { name: "update_group", method: "patch", path: "/groups/{id}", tag: "Groups", summary: "Update a group", scope: "groups:write", body: S.GroupPatch, response: S.Group },
  { name: "delete_group", method: "delete", path: "/groups/{id}", tag: "Groups", summary: "Delete a group", scope: "groups:write", response: Deleted },
  { name: "list_group_members", method: "get", path: "/groups/{id}/members", tag: "Groups", summary: "List a group's learners", scope: "groups:read", query: S.ListQuery, response: S.Learner, list: true },
  { name: "add_group_members", method: "post", path: "/groups/{id}/members", tag: "Groups", summary: "Add learners to a group", scope: "groups:write", body: S.GroupMembersAdd, response: z.object({ added: z.number().int(), alreadyMembers: z.number().int() }) },
  { name: "remove_group_member", method: "delete", path: "/groups/{id}/members/{learnerId}", tag: "Groups", summary: "Remove a learner from a group", scope: "groups:write", response: z.object({ removed: z.boolean() }) },

  { name: "list_courses", method: "get", path: "/courses", tag: "Courses", summary: "List courses", scope: "courses:read", query: S.CourseListQuery, response: S.Course, list: true },
  { name: "create_course", method: "post", path: "/courses", tag: "Courses", summary: "Create a course (DRAFT)", scope: "courses:write", body: CourseCreateInput, response: S.Course, status: 201 },
  { name: "get_course", method: "get", path: "/courses/{id}", tag: "Courses", summary: "Get a course with its lesson outline", scope: "courses:read", response: S.CourseOutline },
  { name: "update_course", method: "patch", path: "/courses/{id}", tag: "Courses", summary: "Update a course's details", scope: "courses:write", body: C.CourseApiPatch, response: S.Course, description: "To set the thumbnail, PUT the image to the URL from POST /courses/{id}/thumbnail first, then send its `key` as thumbnailKey." },
  { name: "delete_course", method: "delete", path: "/courses/{id}", tag: "Courses", summary: "Delete a course (and its lessons and learner progress)", scope: "courses:write", response: Deleted },
  { name: "get_course_full", method: "get", path: "/courses/{id}/full", tag: "Courses", summary: "Get a course with every module and lesson, including content", scope: "courses:read", response: C.CourseFull },
  { name: "check_course_readiness", method: "get", path: "/courses/{id}/readiness", tag: "Courses", summary: "What still blocks publishing", scope: "courses:read", response: C.Readiness },
  { name: "publish_course", method: "post", path: "/courses/{id}/publish", tag: "Courses", summary: "Publish a course", scope: "courses:write", body: C.PublishBody, response: S.Course, description: "Refused (409 not_ready) while readiness reports errors, unless force is true." },
  { name: "unpublish_course", method: "post", path: "/courses/{id}/unpublish", tag: "Courses", summary: "Move a course back to DRAFT", scope: "courses:write", response: S.Course },
  { name: "create_course_thumbnail_upload", method: "post", path: "/courses/{id}/thumbnail", tag: "Courses", summary: "Presigned URL for the course thumbnail image", scope: "courses:write", body: C.ThumbnailUploadBody, response: C.Upload, status: 201 },
  { name: "reorder_course", method: "post", path: "/courses/{id}/reorder", tag: "Courses", summary: "Set the order of modules and/or lessons", scope: "courses:write", body: ReorderInput, response: z.object({ reordered: z.boolean() }) },
  { name: "import_course_content", method: "post", path: "/courses/{id}/import", tag: "Courses", summary: "Write modules, lessons and quizzes in one go", scope: "courses:write", body: C.CourseImportBody, response: z.object({ created: z.record(z.string(), z.number()) }), status: 201, description: "Appends to the course in one transaction. Same document format as the course export / AI builder." },

  { name: "list_modules", method: "get", path: "/courses/{id}/modules", tag: "Course content", summary: "List a course's modules", scope: "courses:read", response: z.array(C.Module) },
  { name: "create_module", method: "post", path: "/courses/{id}/modules", tag: "Course content", summary: "Add a module (section)", scope: "courses:write", body: ModuleCreateInput, response: C.Module, status: 201 },
  { name: "update_module", method: "patch", path: "/courses/{id}/modules/{moduleId}", tag: "Course content", summary: "Rename or move a module", scope: "courses:write", body: ModulePatchInput, response: C.Module },
  { name: "delete_module", method: "delete", path: "/courses/{id}/modules/{moduleId}", tag: "Course content", summary: "Delete a module (its lessons are kept)", scope: "courses:write", response: Deleted },
  { name: "list_lessons", method: "get", path: "/courses/{id}/lessons", tag: "Course content", summary: "List a course's lessons with content", scope: "courses:read", response: z.array(C.Lesson) },
  { name: "create_lesson", method: "post", path: "/courses/{id}/lessons", tag: "Course content", summary: "Add a lesson", scope: "courses:write", body: C.LessonWrite, response: C.Lesson, status: 201, description: "HTML lessons: `content.html`, sanitized on save; read the authoring guide for the block classes. Video lessons: FILE with a READY library item (HLS, watch-time completion), or VIDEO_URL for YouTube/Vimeo." },
  { name: "get_lesson", method: "get", path: "/courses/{id}/lessons/{lessonId}", tag: "Course content", summary: "Get a lesson with its content", scope: "courses:read", response: C.Lesson },
  { name: "update_lesson", method: "patch", path: "/courses/{id}/lessons/{lessonId}", tag: "Course content", summary: "Update a lesson", scope: "courses:write", body: C.LessonPatch, response: C.Lesson },
  { name: "delete_lesson", method: "delete", path: "/courses/{id}/lessons/{lessonId}", tag: "Course content", summary: "Delete a lesson", scope: "courses:write", response: Deleted },

  { name: "list_question_types", method: "get", path: "/question-types", tag: "Assessments", summary: "Question types with their options/answer shapes", scope: "assessments:read", response: z.array(z.record(z.string(), z.unknown())) },
  { name: "list_question_banks", method: "get", path: "/question-banks", tag: "Assessments", summary: "List question banks", scope: "assessments:read", query: S.ListQuery, response: C.QuestionBank, list: true },
  { name: "create_question_bank", method: "post", path: "/question-banks", tag: "Assessments", summary: "Create a question bank", scope: "assessments:write", body: BankCreateInput, response: C.QuestionBank, status: 201 },
  { name: "get_question_bank", method: "get", path: "/question-banks/{id}", tag: "Assessments", summary: "Get a question bank", scope: "assessments:read", response: C.QuestionBank },
  { name: "update_question_bank", method: "patch", path: "/question-banks/{id}", tag: "Assessments", summary: "Rename a question bank", scope: "assessments:write", body: BankPatchInput, response: C.QuestionBank },
  { name: "delete_question_bank", method: "delete", path: "/question-banks/{id}", tag: "Assessments", summary: "Delete a question bank and its questions", scope: "assessments:write", response: Deleted },
  { name: "list_questions", method: "get", path: "/question-banks/{id}/questions", tag: "Assessments", summary: "List a bank's questions (with answer keys)", scope: "assessments:read", query: S.ListQuery, response: C.Question, list: true },
  { name: "create_question", method: "post", path: "/question-banks/{id}/questions", tag: "Assessments", summary: "Add a question to a bank", scope: "assessments:write", body: QuestionCreateInput, response: C.Question, status: 201, description: "Call list_question_types for the options/answer shape of each type. `source` links the question to the lesson (and heading) that teaches it, for review links." },
  { name: "get_question", method: "get", path: "/questions/{id}", tag: "Assessments", summary: "Get a question", scope: "assessments:read", response: C.Question },
  { name: "update_question", method: "patch", path: "/questions/{id}", tag: "Assessments", summary: "Update a question", scope: "assessments:write", body: QuestionPatchInput, response: C.Question },
  { name: "delete_question", method: "delete", path: "/questions/{id}", tag: "Assessments", summary: "Delete a question", scope: "assessments:write", response: Deleted },
  { name: "list_quizzes", method: "get", path: "/quizzes", tag: "Assessments", summary: "List quizzes", scope: "assessments:read", query: S.ListQuery, response: C.Quiz, list: true },
  { name: "create_quiz", method: "post", path: "/quizzes", tag: "Assessments", summary: "Create a quiz", scope: "assessments:write", body: QuizCreateInput, response: C.Quiz, status: 201, description: "Then set its questions and add a QUIZ lesson with content {quizId}." },
  { name: "get_quiz", method: "get", path: "/quizzes/{id}", tag: "Assessments", summary: "Get a quiz with its questions", scope: "assessments:read", response: C.Quiz },
  { name: "update_quiz", method: "patch", path: "/quizzes/{id}", tag: "Assessments", summary: "Update a quiz", scope: "assessments:write", body: QuizPatchInput, response: C.Quiz },
  { name: "delete_quiz", method: "delete", path: "/quizzes/{id}", tag: "Assessments", summary: "Delete a quiz", scope: "assessments:write", response: Deleted },
  { name: "set_quiz_questions", method: "put", path: "/quizzes/{id}/questions", tag: "Assessments", summary: "Replace a quiz's questions", scope: "assessments:write", body: QuizQuestionsInput, response: C.Quiz, readOnly: false },

  { name: "list_library_folders", method: "get", path: "/library/folders", tag: "Media library", summary: "List library folders", scope: "library:read", response: z.array(C.LibraryFolder) },
  { name: "create_library_folder", method: "post", path: "/library/folders", tag: "Media library", summary: "Create a library folder", scope: "library:write", body: FolderCreateInput, response: C.LibraryFolder, status: 201 },
  { name: "list_library_items", method: "get", path: "/library/items", tag: "Media library", summary: "List library items", scope: "library:read", query: C.LibraryItemListQuery, response: C.LibraryItem, list: true },
  { name: "get_library_item", method: "get", path: "/library/items/{id}", tag: "Media library", summary: "Get a library item and its processing status", scope: "library:read", response: C.LibraryItem },
  { name: "update_library_item", method: "patch", path: "/library/items/{id}", tag: "Media library", summary: "Rename or move a library item", scope: "library:write", body: ItemPatchInput, response: C.LibraryItem },
  { name: "reprocess_library_item", method: "post", path: "/library/items/{id}/reprocess", tag: "Media library", summary: "Retry processing a video or audio item", scope: "library:write", response: z.object({ processingStatus: z.string() }) },
  { name: "list_caption_tracks", method: "get", path: "/library/items/{id}/tracks", tag: "Media library", summary: "List a video's subtitle/caption tracks", scope: "library:read", response: z.array(C.Track) },
  { name: "add_caption_track", method: "post", path: "/library/items/{id}/tracks", tag: "Media library", summary: "Add WebVTT/SRT captions to a video", scope: "library:write", body: TrackCreateInput, response: C.Track, status: 201 },
  { name: "create_media_upload", method: "post", path: "/library/uploads", tag: "Media library", summary: "Start uploading a file (presigned part URLs)", scope: "library:write", body: UploadCreateInput, response: C.UploadSession, status: 201, description: "PUT the bytes to the returned URLs yourself (curl), then call complete_media_upload. Files never pass through the API." },
  { name: "presign_media_upload_parts", method: "post", path: "/library/uploads/{id}/parts", tag: "Media library", summary: "More presigned part URLs for an upload", scope: "library:write", body: C.PresignPartsBody, response: C.UploadSession },
  { name: "complete_media_upload", method: "post", path: "/library/uploads/{id}/complete", tag: "Media library", summary: "Finish an upload; video/audio is queued for processing", scope: "library:write", body: UploadCompleteInput, response: C.LibraryItem, status: 201 },
  { name: "import_media_from_url", method: "post", path: "/library/imports", tag: "Media library", summary: "Import a public video/audio file from a URL", scope: "library:write", body: ImportMediaFromUrlInput, response: C.LibraryItem, status: 202, description: "Downloaded and processed in the background; poll get_library_item until READY. A direct file link, not a YouTube/Vimeo page (use a VIDEO_URL lesson for those)." },

  { name: "list_programmes", method: "get", path: "/programmes", tag: "Programmes", summary: "List programmes", scope: "courses:read", query: S.ProgrammeListQuery, response: S.Programme, list: true },
  { name: "get_programme", method: "get", path: "/programmes/{id}", tag: "Programmes", summary: "Get a programme with its courses", scope: "courses:read", response: S.Programme },

  { name: "list_enrollments", method: "get", path: "/enrollments", tag: "Enrollments", summary: "List enrolments", scope: "enrollments:read", query: S.EnrollmentListQuery, response: S.Enrollment, list: true },
  { name: "enroll_learner", method: "post", path: "/enrollments", tag: "Enrollments", summary: "Enrol a learner on a course", scope: "enrollments:write", body: S.EnrollmentCreate, response: S.Enrollment, status: 201, description: "Idempotent: 200 with the existing enrolment if already enrolled." },
  { name: "get_enrollment", method: "get", path: "/enrollments/{id}", tag: "Enrollments", summary: "Get an enrolment", scope: "enrollments:read", response: S.Enrollment },
  { name: "delete_enrollment", method: "delete", path: "/enrollments/{id}", tag: "Enrollments", summary: "Unenrol (deletes progress)", scope: "enrollments:write", response: Deleted },
  { name: "get_enrollment_progress", method: "get", path: "/enrollments/{id}/progress", tag: "Enrollments", summary: "Per-lesson progress", scope: "enrollments:read", response: S.EnrollmentProgress },

  { name: "list_exams", method: "get", path: "/exams", tag: "Exams", summary: "List exams", scope: "exams:read", query: S.ExamListQuery, response: S.Exam, list: true },
  { name: "get_exam", method: "get", path: "/exams/{id}", tag: "Exams", summary: "Get an exam", scope: "exams:read", response: S.Exam },
  { name: "list_exam_sittings", method: "get", path: "/exams/{id}/sittings", tag: "Exams", summary: "List an exam's sittings", scope: "exams:read", query: S.ListQuery, response: S.Sitting, list: true },
  { name: "list_exam_candidates", method: "get", path: "/exams/{id}/candidates", tag: "Exams", summary: "List candidates", scope: "exams:read", query: S.ListQuery, response: S.Candidate, list: true },
  { name: "add_exam_candidates", method: "post", path: "/exams/{id}/candidates", tag: "Exams", summary: "Add up to 500 candidates (PINs returned once)", scope: "exams:write", body: S.CandidatesCreate, response: z.array(S.IssuedCandidate), status: 201, description: "Send an Idempotency-Key: a retry without one issues new PINs." },
  { name: "import_exam_candidates", method: "post", path: "/exams/{id}/candidates/import", tag: "Exams", summary: "Import up to 5000 candidates (JSON or CSV)", scope: "exams:write", body: S.CandidatesImport, response: z.array(S.IssuedCandidate), status: 201 },
  { name: "list_exam_attempts", method: "get", path: "/exams/{id}/attempts", tag: "Exams", summary: "List attempts and results", scope: "results:read", query: S.AttemptListQuery, response: S.ExamAttempt, list: true },
  { name: "release_exam_results", method: "post", path: "/exams/{id}/release-results", tag: "Exams", summary: "Release marked results", scope: "exams:write", body: S.ReleaseResults, response: z.object({ released: z.number().int() }) },

  { name: "list_quiz_attempts", method: "get", path: "/quiz-attempts", tag: "Results", summary: "List quiz attempts", scope: "results:read", query: S.QuizAttemptListQuery, response: S.QuizAttempt, list: true },

  { name: "list_certificate_awards", method: "get", path: "/certificates/awards", tag: "Certificates", summary: "List issued certificates", scope: "certificates:read", query: S.AwardListQuery, response: S.CertificateAward, list: true },
  { name: "verify_certificate", method: "get", path: "/certificates/verify/{serial}", tag: "Certificates", summary: "Verify a certificate serial", scope: "certificates:read", response: S.CertificateVerification },

  { name: "list_payments", method: "get", path: "/payments", tag: "Payments", summary: "List course or programme payments", scope: "payments:read", query: S.PaymentListQuery, response: S.Payment, list: true },
  { name: "list_fees", method: "get", path: "/fees", tag: "Payments", summary: "List fees", scope: "payments:read", query: S.FeeListQuery, response: S.Fee, list: true },
  { name: "list_fee_payments", method: "get", path: "/fees/{id}/payments", tag: "Payments", summary: "List payments against a fee", scope: "payments:read", query: S.ListQuery, response: S.FeePayment, list: true },

  { name: "list_events", method: "get", path: "/events", tag: "Events", summary: "List calendar events", scope: "events:read", query: S.EventListQuery, response: S.CalendarEvent, list: true },
  { name: "create_event", method: "post", path: "/events", tag: "Events", summary: "Create an event / live class", scope: "events:write", body: S.EventCreate, response: S.CalendarEvent, status: 201 },
  { name: "get_event", method: "get", path: "/events/{id}", tag: "Events", summary: "Get an event", scope: "events:read", response: S.CalendarEvent },
  { name: "update_event", method: "patch", path: "/events/{id}", tag: "Events", summary: "Update an event", scope: "events:write", body: S.EventPatch, response: S.CalendarEvent },
  { name: "delete_event", method: "delete", path: "/events/{id}", tag: "Events", summary: "Delete an event", scope: "events:write", response: Deleted },

  { name: "list_webhooks", method: "get", path: "/webhooks", tag: "Webhooks", summary: "List webhook subscriptions", scope: "webhooks:manage", query: S.ListQuery, response: S.WebhookSubscription, list: true },
  { name: "create_webhook", method: "post", path: "/webhooks", tag: "Webhooks", summary: "Subscribe (REST hook)", scope: "webhooks:manage", body: S.WebhookSubscribe, response: S.WebhookSubscriptionCreated, status: 201, description: "For Zapier, Make and n8n. The secret is returned once." },
  { name: "delete_webhook", method: "delete", path: "/webhooks/{id}", tag: "Webhooks", summary: "Unsubscribe", scope: "webhooks:manage", response: Deleted },
];

export const OPERATIONS: Operation[] = [...CORE_OPERATIONS, ...ADMIN_OPERATIONS, ...ANALYTICS_OPERATIONS];

/** Named schemas → OpenAPI components.schemas. */
export const NAMED_SCHEMAS: Array<[string, z.ZodType]> = [
  ...ADMIN_NAMED_SCHEMAS,
  ...ANALYTICS_NAMED_SCHEMAS,
  ["Me", S.Me],
  ["Learner", S.Learner],
  ["BulkResult", S.BulkResult],
  ["LoginLink", S.LoginLink],
  ["SsoLaunchResult", S.SsoLaunchResult],
  ["Group", S.Group],
  ["Course", S.Course],
  ["CourseOutline", S.CourseOutline],
  ["CourseFull", C.CourseFull],
  ["Readiness", C.Readiness],
  ["Module", C.Module],
  ["Lesson", C.Lesson],
  ["QuestionBank", C.QuestionBank],
  ["Question", C.Question],
  ["Quiz", C.Quiz],
  ["LibraryFolder", C.LibraryFolder],
  ["LibraryItem", C.LibraryItem],
  ["UploadSession", C.UploadSession],
  ["Track", C.Track],
  ["Programme", S.Programme],
  ["Enrollment", S.Enrollment],
  ["EnrollmentProgress", S.EnrollmentProgress],
  ["Exam", S.Exam],
  ["Sitting", S.Sitting],
  ["Candidate", S.Candidate],
  ["IssuedCandidate", S.IssuedCandidate],
  ["ExamAttempt", S.ExamAttempt],
  ["QuizAttempt", S.QuizAttempt],
  ["CertificateAward", S.CertificateAward],
  ["CertificateVerification", S.CertificateVerification],
  ["Payment", S.Payment],
  ["Fee", S.Fee],
  ["FeePayment", S.FeePayment],
  ["CalendarEvent", S.CalendarEvent],
  ["WebhookSubscription", S.WebhookSubscription],
  ["WebhookSubscriptionCreated", S.WebhookSubscriptionCreated],
];

export function pathParamsOf(path: string): string[] {
  return [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
}

/** "/courses/{id}/lessons/{lessonId}" → "courses/[id]/lessons/[lessonId]". */
export function routeKeyOf(path: string): string {
  return path.replace(/^\//, "").replace(/\{(\w+)\}/g, "[$1]");
}

export type RouteHandler = (request: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

/** The REST handler behind an operation. */
export async function loadHandler(op: Operation): Promise<RouteHandler> {
  const load = ROUTE_MODULES[routeKeyOf(op.path)];
  if (!load) throw new Error(`No route module for ${op.path}`);
  const mod = await load();
  const handler = mod[op.method.toUpperCase()];
  if (typeof handler !== "function") throw new Error(`${op.path} has no ${op.method.toUpperCase()} handler`);
  return handler as RouteHandler;
}

export function findOperation(name: string): Operation | undefined {
  return OPERATIONS.find((o) => o.name === name);
}
