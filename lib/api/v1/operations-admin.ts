import { z } from "zod";
import type { Operation } from "./operations";
import * as S from "./schemas";
import * as A from "./admin-schemas";
import {
  ProgrammeCourseAddInput,
  ProgrammeCoursesInput,
  ProgrammeCreateInput,
  ProgrammePatchInput,
  ProgrammeReorderInput,
} from "@/lib/programmes/service";
import { SectionCreateInput, SectionItemsInput, SectionPatchInput } from "@/lib/exams/service";
import { AssignmentCreateInput, AssignmentPatchInput, GradeInput } from "@/lib/assignments/service";

/**
 * Developer API operations for the academy-administration areas (programmes,
 * exam authoring, certificates, assignments, messaging, staff, settings, the
 * activity log and developer data). Merged into OPERATIONS by ./operations.ts,
 * so each entry is also an OpenAPI path and an MCP tool.
 */

const Deleted = A.Deleted;
const Removed = A.Removed;

export const ADMIN_OPERATIONS: Operation[] = [
  /* ── Programmes ── */
  { name: "create_programme", method: "post", path: "/programmes", tag: "Programmes", summary: "Create a programme (DRAFT)", scope: "programmes:write", body: ProgrammeCreateInput, response: S.Programme, status: 201, description: "A programme groups courses into a pathway (a diploma, a track). Then add courses with add_programme_course and publish_programme. The courses must be published for learners to be enrolled on them." },
  { name: "update_programme", method: "patch", path: "/programmes/{id}", tag: "Programmes", summary: "Update a programme's details", scope: "programmes:write", body: ProgrammePatchInput, response: S.Programme },
  { name: "delete_programme", method: "delete", path: "/programmes/{id}", tag: "Programmes", summary: "Delete a programme (its courses are kept)", scope: "programmes:write", response: Deleted, description: "Removes the programme, its course list and programme enrolments. Course enrolments and the courses themselves stay." },
  { name: "publish_programme", method: "post", path: "/programmes/{id}/publish", tag: "Programmes", summary: "Publish a programme", scope: "programmes:write", response: S.Programme },
  { name: "unpublish_programme", method: "post", path: "/programmes/{id}/unpublish", tag: "Programmes", summary: "Move a programme back to DRAFT", scope: "programmes:write", response: S.Programme },
  { name: "set_programme_courses", method: "put", path: "/programmes/{id}/courses", tag: "Programmes", summary: "Replace a programme's course list", scope: "programmes:write", body: ProgrammeCoursesInput, response: S.Programme, readOnly: false, destructive: true, description: "The full list, in order (sortOrder defaults to the array position). Courses left out are removed from the programme. To change one course, use add_programme_course / remove_programme_course." },
  { name: "add_programme_course", method: "post", path: "/programmes/{id}/courses", tag: "Programmes", summary: "Add a course to a programme", scope: "programmes:write", body: ProgrammeCourseAddInput, response: S.Programme, description: "Appended at the end unless sortOrder is given. Sending a course already in the programme updates its required / groupLabel / sortOrder." },
  { name: "remove_programme_course", method: "delete", path: "/programmes/{id}/courses/{courseId}", tag: "Programmes", summary: "Remove a course from a programme (the course is kept)", scope: "programmes:write", response: Removed },
  { name: "reorder_programme_courses", method: "post", path: "/programmes/{id}/reorder", tag: "Programmes", summary: "Set the order of a programme's courses", scope: "programmes:write", body: ProgrammeReorderInput, response: S.Programme },
  { name: "list_programme_enrollments", method: "get", path: "/programmes/{id}/enrollments", tag: "Programmes", summary: "List a programme's learners", scope: "enrollments:read", query: A.ProgrammeEnrollmentListQuery, response: A.ProgrammeEnrollment, list: true },
  { name: "enroll_learner_in_programme", method: "post", path: "/programmes/{id}/enrollments", tag: "Programmes", summary: "Enrol a learner on a programme", scope: "enrollments:write", body: A.ProgrammeEnrollmentCreate, response: A.ProgrammeEnrollment, status: 201, description: "Enrols the learner on every PUBLISHED course of the programme (any price or visibility) and records programme membership. 201 when new to the programme, 200 when already a member (courses published since are still added). The learner gets one confirmation email on first enrolment." },

  /* ── Exam authoring ── */
  { name: "create_exam", method: "post", path: "/exams", tag: "Exam authoring", summary: "Create an exam (DRAFT, one empty section)", scope: "exams:write", body: A.ExamCreate, response: A.ExamSettings, status: 201, description: "Then: update_exam for timing, window and rules; add questions with search_exam_bank_questions + add_exam_section_questions (or random pools via update_exam_section); check_exam_readiness; publish_exam. A STANDALONE exam is for invited candidates (add_exam_candidates); a COURSE exam is open to the course's enrolees." },
  { name: "update_exam", method: "patch", path: "/exams/{id}", tag: "Exam authoring", summary: "Update an exam's settings", scope: "exams:write", body: A.ExamPatch, response: A.ExamSettings, description: "Settings can change at any time, even after candidates have sat it. Dates are ISO 8601 with an offset. toolsJson / securityJson replace the whole object." },
  { name: "delete_exam", method: "delete", path: "/exams/{id}", tag: "Exam authoring", summary: "Delete an exam", scope: "exams:write", response: Deleted, description: "Refused (409) once anyone has an attempt (archive it with set_exam_status instead) or while a course lesson opens it." },
  { name: "publish_exam", method: "post", path: "/exams/{id}/publish", tag: "Exam authoring", summary: "Publish an exam", scope: "exams:write", response: A.ExamPublished, description: "Runs the publish checklist first and refuses (422 not_ready, listing the problems) while it has errors. Call check_exam_readiness to see the checklist without publishing." },
  { name: "set_exam_status", method: "post", path: "/exams/{id}/status", tag: "Exam authoring", summary: "Unpublish, close or archive an exam", scope: "exams:write", body: A.ExamStatusChange, response: A.ExamSettings, description: "DRAFT (unpublish) only before anyone has sat it. Use publish_exam to publish." },
  { name: "check_exam_readiness", method: "get", path: "/exams/{id}/readiness", tag: "Exam authoring", summary: "The publish checklist and question availability", scope: "exams:read", response: A.ExamReadiness },
  { name: "link_exam_to_course", method: "post", path: "/exams/{id}/course", tag: "Exam authoring", summary: "Tie an exam to a course, or make it standalone", scope: "exams:write", body: A.ExamCourseLink, response: A.ExamSettings, description: "With a courseId the exam becomes a COURSE exam; a standalone exam with nobody invited yet opens to the course's enrolees (one with an invite list keeps it: change accessMode with update_exam). With null it becomes STANDALONE and enrolee access falls back to invited candidates. To show the exam inside the course, also add an EXAM lesson (create_lesson, content {examId})." },
  { name: "list_exam_sections", method: "get", path: "/exams/{id}/sections", tag: "Exam authoring", summary: "Get the exam paper: sections, pools and placed questions", scope: "exams:write", response: z.array(A.ExamSection), description: "Question prompts and points, never answer keys. Needs exams:write because it reveals the paper." },
  { name: "create_exam_section", method: "post", path: "/exams/{id}/sections", tag: "Exam authoring", summary: "Add a section to an exam", scope: "exams:write", body: SectionCreateInput, response: A.ExamSection, status: 201, description: "Refused (409 paper_locked) once candidates have started the exam." },
  { name: "update_exam_section", method: "patch", path: "/exams/{id}/sections/{sectionId}", tag: "Exam authoring", summary: "Update a section (title, timing, shuffle, random pools)", scope: "exams:write", body: SectionPatchInput, response: A.ExamSection, description: "poolsJson replaces the section's random-draw rules: [{id, bankId, count, tagIds?, difficulty?, types?, points?}] — each rule draws `count` questions from a bank at sitting time. Title and instructions can change any time; timing, shuffle and pools lock once the exam has been sat." },
  { name: "delete_exam_section", method: "delete", path: "/exams/{id}/sections/{sectionId}", tag: "Exam authoring", summary: "Delete a section", scope: "exams:write", response: Deleted, description: "An exam keeps at least one section. Locked once the exam has been sat." },
  { name: "reorder_exam_sections", method: "post", path: "/exams/{id}/reorder", tag: "Exam authoring", summary: "Set the order of an exam's sections", scope: "exams:write", body: A.SectionReorder, response: z.array(A.ExamSection) },
  { name: "search_exam_bank_questions", method: "get", path: "/exams/{id}/bank-questions", tag: "Exam authoring", summary: "Search a question bank for questions to place in an exam", scope: "exams:write", query: A.BankQuestionQuery, response: A.BankQuestionResults, description: "Up to 300 matches, each with usedInSectionId when already in this exam (a question can appear once per exam)." },
  { name: "add_exam_section_questions", method: "post", path: "/exams/{id}/sections/{sectionId}/items", tag: "Exam authoring", summary: "Add bank questions to a section", scope: "exams:write", body: SectionItemsInput, response: A.SectionItemsResult, description: "Appends in the order given; `points` overrides the question's own points for this exam. Questions already in the section keep their place. Refused (409) if a question is in another section of this exam, or once the exam has been sat." },
  { name: "set_exam_section_questions", method: "put", path: "/exams/{id}/sections/{sectionId}/items", tag: "Exam authoring", summary: "Replace a section's questions", scope: "exams:write", body: SectionItemsInput, response: A.SectionItemsResult, readOnly: false, destructive: true, description: "The full list, in order. Questions left out are removed from the section (they stay in their bank)." },
  { name: "remove_exam_section_question", method: "delete", path: "/exams/{id}/sections/{sectionId}/items/{questionId}", tag: "Exam authoring", summary: "Remove a question from a section", scope: "exams:write", response: Removed },
  { name: "create_exam_sitting", method: "post", path: "/exams/{id}/sittings", tag: "Exam authoring", summary: "Add a sitting (time slot / venue / IP range)", scope: "exams:write", body: A.SittingCreate, response: S.Sitting, status: 201 },

  /* ── Certificates ── */
  { name: "list_certificate_templates", method: "get", path: "/certificates", tag: "Certificates", summary: "List certificate templates", scope: "certificates:read", query: A.CertificateTemplateListQuery, response: A.CertificateTemplate, list: true },
  { name: "create_certificate_template", method: "post", path: "/certificates", tag: "Certificates", summary: "Create a certificate template", scope: "certificates:write", body: A.CertificateTemplateCreate, response: A.CertificateTemplate, status: 201, description: "Uses the default design; staff can restyle it in the certificate editor. Linked to a course (or programme), it is issued automatically when a learner completes it." },
  { name: "get_certificate_template", method: "get", path: "/certificates/{id}", tag: "Certificates", summary: "Get a certificate template", scope: "certificates:read", response: A.CertificateTemplate },
  { name: "attach_certificate_template", method: "post", path: "/certificates/{id}/attach", tag: "Certificates", summary: "Award a template on completing a course or programme", scope: "certificates:write", body: A.CertificateAttach, response: A.CertificateTemplate, description: "Replaces any previous link. Learners who already completed it are not issued retroactively; use issue_certificate for them." },
  { name: "detach_certificate_template", method: "post", path: "/certificates/{id}/detach", tag: "Certificates", summary: "Stop awarding a template automatically", scope: "certificates:write", response: A.CertificateTemplate, description: "Certificates already issued stay valid." },
  { name: "issue_certificate", method: "post", path: "/certificates/awards", tag: "Certificates", summary: "Issue a certificate to a learner", scope: "certificates:write", body: A.CertificateIssue, response: S.CertificateAward, status: 201, description: "201 with a new serial; 200 with the existing award if the learner already holds this template. Fires certificate.issued on a new award." },
  { name: "revoke_certificate", method: "delete", path: "/certificates/awards/{id}", tag: "Certificates", summary: "Revoke an issued certificate", scope: "certificates:write", response: Deleted, description: "Deletes the award; its serial stops verifying. Issuing again later mints a new serial." },

  /* ── Assignments ── */
  { name: "list_assignments", method: "get", path: "/assignments", tag: "Assignments", summary: "List assignments", scope: "assignments:read", query: A.AssignmentListQuery, response: A.Assignment, list: true },
  { name: "create_assignment", method: "post", path: "/assignments", tag: "Assignments", summary: "Create an assignment on a course", scope: "assignments:write", body: AssignmentCreateInput, response: A.Assignment, status: 201, description: "A draft unless publish is true. dueAt is ISO 8601 (UTC, e.g. 2026-12-20T17:00:00Z)." },
  { name: "get_assignment", method: "get", path: "/assignments/{id}", tag: "Assignments", summary: "Get an assignment", scope: "assignments:read", response: A.Assignment },
  { name: "update_assignment", method: "patch", path: "/assignments/{id}", tag: "Assignments", summary: "Update or publish an assignment", scope: "assignments:write", body: AssignmentPatchInput, response: A.Assignment },
  { name: "delete_assignment", method: "delete", path: "/assignments/{id}", tag: "Assignments", summary: "Delete an assignment with its submissions and grades", scope: "assignments:write", response: Deleted },
  { name: "list_assignment_submissions", method: "get", path: "/assignments/{id}/submissions", tag: "Assignments", summary: "List an assignment's submissions", scope: "assignments:read", query: A.SubmissionListQuery, response: A.Submission, list: true },
  { name: "grade_submission", method: "post", path: "/assignments/{id}/submissions/{submissionId}/grade", tag: "Assignments", summary: "Grade a submission", scope: "assignments:write", body: GradeInput, response: A.GradeResult, description: "Grades or re-grades (points up to the assignment's maxPoints, optional feedback) and marks the submission GRADED. The learner sees it on their assignment." },

  /* ── Messages ── */
  { name: "send_message", method: "post", path: "/messages", tag: "Messages", summary: "Send a message or announcement to learners", scope: "messages:write", body: A.MessageSend, response: A.MessageSent, status: 201, description: "Delivered to each recipient's inbox and notification bell, and by email, as each learner's notification preferences allow — exactly as when staff send it. audience ALL reaches every learner in the academy: prefer LEARNER, GROUP or COURSE. Send an Idempotency-Key so a retry does not send twice." },

  /* ── Staff, settings, activity ── */
  { name: "list_staff", method: "get", path: "/staff", tag: "Staff", summary: "List staff members and their roles", scope: "staff:read", query: A.StaffListQuery, response: A.StaffMember, list: true },
  { name: "get_staff_member", method: "get", path: "/staff/{id}", tag: "Staff", summary: "Get a staff member", scope: "staff:read", response: A.StaffMember },
  { name: "get_academy_settings", method: "get", path: "/settings", tag: "Settings", summary: "Academy profile, locale and branding", scope: "settings:read", response: A.AcademySettings, description: "Name, site URL, timezone, locale, currency, colours and logo URLs: use them to match the academy's voice and branding in content you create." },
  { name: "list_activity_log", method: "get", path: "/audit", tag: "Activity log", summary: "List the academy's activity log", scope: "audit:read", query: A.AuditListQuery, response: A.ActivityLogEntry, list: true, description: "Every change by staff, API keys and the system, newest first. API-key entries have actorType API_KEY and actorId = the key's id (get_api_key_info)." },

  /* ── Developer ── */
  { name: "list_webhook_events", method: "get", path: "/developer/webhook-events", tag: "Developer", summary: "List webhook events sent to subscribers", scope: "webhooks:manage", query: A.WebhookEventListQuery, response: A.WebhookEventOut, list: true, description: "Only events at least one active endpoint subscribed to are recorded." },
  { name: "list_webhook_deliveries", method: "get", path: "/developer/webhook-deliveries", tag: "Developer", summary: "List webhook delivery attempts", scope: "webhooks:manage", query: A.WebhookDeliveryListQuery, response: A.WebhookDeliveryOut, list: true, description: "Per endpoint, with status, attempts, the endpoint's response code and the first 2 KB of its body. FAILED deliveries are retried with backoff; DEAD ones gave up." },
  { name: "list_api_request_logs", method: "get", path: "/developer/request-logs", tag: "Developer", summary: "This key's recent API requests", scope: "webhooks:manage", query: A.RequestLogListQuery, response: A.RequestLogOut, list: true, description: "REST and MCP calls made with this key, with status, duration and error code: useful for debugging an integration." },
];

/** Extra named schemas for OpenAPI components. */
export const ADMIN_NAMED_SCHEMAS: Array<[string, z.ZodType]> = [
  ["ProgrammeEnrollment", A.ProgrammeEnrollment],
  ["ExamSettings", A.ExamSettings],
  ["ExamSection", A.ExamSection],
  ["ExamReadiness", A.ExamReadiness],
  ["CertificateTemplate", A.CertificateTemplate],
  ["Assignment", A.Assignment],
  ["Submission", A.Submission],
  ["GradeResult", A.GradeResult],
  ["MessageSent", A.MessageSent],
  ["StaffMember", A.StaffMember],
  ["AcademySettings", A.AcademySettings],
  ["ActivityLogEntry", A.ActivityLogEntry],
  ["WebhookEvent", A.WebhookEventOut],
  ["WebhookDelivery", A.WebhookDeliveryOut],
  ["ApiRequestLog", A.RequestLogOut],
];
