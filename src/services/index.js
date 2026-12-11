import { AuthService } from './AuthService.js'
import { AiChatService } from './AiChatService.js'
import { AiService } from './AiService.js'
import { DocService } from './DocService.js'
import { TicketService } from './TicketService.js'
// /core/fleet/* — the fleet's first-class collections (runs/metrics/events +
// per-node config), workspace-scoped (CORE-FLEET-COLLECTIONS-API-1). See FleetService.js.
import { FleetService } from './FleetService.js'
import { AssistantsService } from './AssistantsService.js'
// /core/ai-boards/* — `ai.boards`, the assistant's Page mode (generated
// boards from the installed apps). See AiBoardsService.js.
import { AiBoardsService } from './AiBoardsService.js'
import { AnalyzedService } from './AnalyzedService.js'
// /core/growth/* — the Symbols sign-up funnel + accounts for the Growth app
// (system org only; fly docs/FUNNEL.md §3). See GrowthService.js.
import { GrowthService } from './GrowthService.js'
import { ResourceLinkService } from './ResourceLinkService.js'
import { ShareLinkService } from './ShareLinkService.js'
import { CollabService } from './CollabService.js'
import { ProjectService } from './ProjectService.js'
import { PlanService } from './PlanService.js'
import { SubscriptionService } from './SubscriptionService.js'
import { FileService } from './FileService.js'
import { PaymentService } from './PaymentService.js'
import { DnsService } from './DnsService.js'
import { BranchService } from './BranchService.js'
import { PullRequestService } from './PullRequestService.js'
import { AdminService } from './AdminService.js'
import { ScreenshotService } from './ScreenshotService.js'
import { TrackingService } from './TrackingService.js'
import { WaitlistService } from './WaitlistService.js'
// /core/onboarding/research — POB, the public website read before sign-up.
import { OnboardingResearchService } from './OnboardingResearchService.js'
import { PublicOnboardingService } from './PublicOnboardingService.js'
// /core/workspaces/:id/imports — POB, the import core (upload, preview, run, undo).
import { ImportsService } from './ImportsService.js'
import { MetricsService } from './MetricsService.js'
import { IntegrationService } from './IntegrationService.js'
import { FeatureFlagService } from './FeatureFlagService.js'
import { OrganizationService } from './OrganizationService.js'
import { WorkspaceService } from './WorkspaceService.js'
// Single-round-trip boot composite (GET /core/boot) — collapses the
// workspace shell's boot-sequence waterfall (getMe -> getOrganization +
// listWorkspaces + getWorkspace -> users.members + homeDashboardPrefs) into
// one call. See BootService.js.
import { BootService } from './BootService.js'
// /core/mcp-connectors/* — workspace MCP registry. Replaces shared/mcp's
// raw _serverFetch (integrations remediation #6). See McpConnectorService.js.
import { McpConnectorService } from './McpConnectorService.js'
// /core/ai/voice/* — voice v2 STT (Groq whisper) + TTS (ElevenLabs) for the
// workspace voice overlay. See VoiceService.js + architecture/VOICE_COMMANDS.md.
import { VoiceService } from './VoiceService.js'
// WorkspaceProjectService lives here like every other service. It used to be a
// separate @symbo.ls/workspace-project-supabase package, split out so the SDK
// core could stay "Mongo-only" while that package carried the PostgREST
// passthrough machinery. That machinery is deleted, so the split had nothing
// left to isolate and the name described something that no longer existed.
// (Re-exported from the block at the bottom, like its peers.)
import {
  WorkspaceProjectService,
  workspaceProjectBaseUrl
} from './WorkspaceProjectService.js'
import { AllocationRuleService } from './AllocationRuleService.js'
import { SharedAssetService } from './SharedAssetService.js'
import { CreditsService } from './CreditsService.js'
// Phase-1 spine services (WORKSPACE_DATA_MODEL §6.5/§6.8/§7/§8) — Mongo-
// native, peers to Ticket/Doc/Analyzed over the main server's /core/* routes.
import { ProposedActionService } from './ProposedActionService.js'
import { WorkflowService } from './WorkflowService.js'
import { FieldDefService } from './FieldDefService.js'
import { RecordCollectionService } from './RecordCollectionService.js'
// Phase-2 directory services (WORKSPACE_DATA_MODEL §5) — the Party Directory:
// Mongo-native, peers to the spine over the main server's /core/* routes.
import { PartyService } from './PartyService.js'
import { InteractionService } from './InteractionService.js'
import { SegmentService } from './SegmentService.js'
// CRM core (roadmap 1.1) — Lead and Deal as registered server entities over
// /core/leads + /core/deals: pipelines, server-side filters/sort/paging, row
// visibility, moves, re-open, lead → deal conversion.
import { LeadService } from './LeadService.js'
import { DealService } from './DealService.js'
// CRM lead sources (roadmap 2.1/2.3/2.5/5.2) — /core/lead-sources: intake
// channels, ingestion issues, CSV + Bitrix24 imports, the public web form.
import { LeadSourceService } from './LeadSourceService.js'
// CRM communications — /core/channels: WhatsApp (Meta Cloud API) + SMS / voice
// (a Georgian operator) numbers, the inbox, the one timeline, send, click-to-call.
import { ChannelService } from './ChannelService.js'
import { CrmService } from './CrmService.js'
// Phase-3 commerce services (WORKSPACE_DATA_MODEL §6.2/§6.3/§6.4) — the
// tenant-finance spine: catalog (products + prices), the workspace's own
// company profile, agreements, invoices, transactions. Mongo-native, peers
// to the Phase-1 spine + Phase-2 directory over the main server's /core/*
// routes.
import { ProductService } from './ProductService.js'
import { PriceService } from './PriceService.js'
import { CompanyProfileService } from './CompanyProfileService.js'
import { AgreementService } from './AgreementService.js'
import { InvoiceService } from './InvoiceService.js'
import { TransactionService } from './TransactionService.js'
// §7 spine capabilities (WORKSPACE_DATA_MODEL §7.3–§7.6/§6.9) — the polymorphic
// surfaces every entity (shared + records) hangs on, keyed on entityRef
// { type, id }: comments (threaded discussion), attachments (files on
// anything), watchers (subscribe anyone to anything), activity-entries (the
// read-only timeline), tags (the workspace tag registry). Mongo-native, peers
// to the Phase-1 spine + Phase-2 directory + Phase-3 commerce over the main
// server's /core/* routes.
import { CommentService } from './CommentService.js'
import { AttachmentService } from './AttachmentService.js'
import { WatcherService } from './WatcherService.js'
import { ActivityEntryService } from './ActivityEntryService.js'
import { TagService } from './TagService.js'
import { RegistryService } from './RegistryService.js'
// Phase-4 scheduling services (WORKSPACE_DATA_MODEL §6.5/§6.7/§6.8) — the
// scheduling & service surfaces: bookings (party-facing commitments, +/confirm
// +cancel-delete), availability-rules (per-user freebusy), conversations (two-
// way threads + a /messages sub-resource), recurrences (the generic rrule
// scheduler). Mongo-native, peers to the Phase-1 spine + Phase-2 directory +
// Phase-3 commerce + §7 capabilities over the main server's /core/* routes.
import { BookingService } from './BookingService.js'
import { AvailabilityRuleService } from './AvailabilityRuleService.js'
import { ConversationService } from './ConversationService.js'
import { RecurrenceService } from './RecurrenceService.js'
// The built-in mail client (architecture/MAIL.md §5.2) — /core/mail/*. Wraps
// only the routes registered today: the §3.2a setup gate, the member account
// reads/writes + connect, the admin health + audit surface, the §5.7 send
// path and the §5.2/§5.6 read path (threads, bodies, signed attachment
// URLs). Search, links, tenant and webhooks arrive with their own tickets.
import { MailService } from './MailService.js'
import { CanvasLayoutService } from './CanvasLayoutService.js'
// Entity references — /core/workspaces/:wsId/refs/{resolve,relations}
// plus the workspace search route beside them. One address form
// (`ref:<type>:<id>`) for every workspace surface. See RefsService.js.
import { RefsService } from './RefsService.js'
import { MeetService } from './MeetService.js'
import { CalendarService } from './CalendarService.js'
import { BuildsService } from './BuildsService.js'
// Public, unauthenticated natali storefront catalog reads (tickets/server.md
// "storefront catalog read API", NAT-V1-25..30) — peer to ProductService but
// with NO workspace-membership identity (anonymous shoppers).
import { StorefrontService } from './StorefrontService.js'
// Party portal (/core/storefront/:ws/portal/* + /party-portal/*): an outside
// party's own rows (storefront-customer token) + the staff decisions.
import { PartyPortalService } from './PartyPortalService.js'
// Generic opt-in ANONYMOUS records surface (/core/public/*) — list / get /
// submit / vote on collections whose owner set RecordCollection.public.
import { PublicCollectionService } from './PublicCollectionService.js'
// ANONYMOUS public booking intake (/core/bookings/public/*, SITES-4) — a
// published site lists a workspace's services and files a booking request.
import { PublicBookingService } from './PublicBookingService.js'
// Persona sessions — role simulation ("view as <role>"), never per-person
// impersonation. /core/persona/* on the main server; scope resolution is
// server-side in claimsToScope (server 886a9b27). See PersonaService.js.
import { PersonaService, PERSONA_TARGET_ROLES } from './PersonaService.js'

const createService = (ServiceClass, config) => new ServiceClass(config)

// Export service creators
export const createAuthService = (config) => createService(AuthService, config)

export const createCollabService = (config) =>
  createService(CollabService, config)

export const createProjectService = (config) =>
  createService(ProjectService, config)

export const createPlanService = (config) => createService(PlanService, config)

export const createSubscriptionService = (config) =>
  createService(SubscriptionService, config)

export const createFileService = (config) => createService(FileService, config)

export const createPaymentService = (config) =>
  createService(PaymentService, config)

export const createDnsService = (config) => createService(DnsService, config)

export const createBranchService = (config) =>
  createService(BranchService, config)

export const createPullRequestService = (config) =>
  createService(PullRequestService, config)

export const createAdminService = (config) =>
  createService(AdminService, config)

export const createScreenshotService = (config) =>
  createService(ScreenshotService, config)

export const createTrackingService = (config) =>
  createService(TrackingService, config)

export const createWaitlistService = (config) =>
  createService(WaitlistService, config)

export const createOnboardingResearchService = (config) =>
  createService(OnboardingResearchService, config)

export const createPublicOnboardingService = (config) =>
  createService(PublicOnboardingService, config)

export const createImportsService = (config) =>
  createService(ImportsService, config)

export const createMetricsService = (config) =>
  createService(MetricsService, config)

export const createIntegrationService = (config) =>
  createService(IntegrationService, config)

export const createFeatureFlagService = (config) =>
  createService(FeatureFlagService, config)

export const createOrganizationService = (config) =>
  createService(OrganizationService, config)

// Workspace service factory. Intranet org switcher + /data/organizations
// enrichment both depend on listWorkspaces here.
export const createWorkspaceService = (config) =>
  createService(WorkspaceService, config)

// Boot service factory — GET /core/boot single-round-trip composite.
export const createBootService = (config) => createService(BootService, config)

export const createMcpConnectorService = (config) =>
  createService(McpConnectorService, config)

export const createVoiceService = (config) =>
  createService(VoiceService, config)

// Workspace-project service — typed surface against
// next.api.symbols.app/workspace-project/* (the
// @symbo-ls/server-workspace-project wrapper). Distinct from
// WorkspaceService (workspace-org CRUD via /core/workspaces).
export const createWorkspaceProjectService = (config) =>
  createService(WorkspaceProjectService, config)

export const createAiChatService = (config) =>
  createService(AiChatService, config)

// Unified AI surface — single entry point for every UI consumer
// (AppAssistant, CanvasPromptTextarea, ticket standup/detail, simone
// extension). Routes by provider mode (simone / providers / local),
// classifies intent (build / answer / action), and respects authMode
// (ask / auto). See AiService.js for the full contract.
export const createAiService = (config) => createService(AiService, config)

export const createDocService = (config) => createService(DocService, config)

export const createTicketService = (config) =>
  createService(TicketService, config)

export const createFleetService = (config) =>
  createService(FleetService, config)

export const createAssistantsService = (config) =>
  createService(AssistantsService, config)

export const createAiBoardsService = (config) =>
  createService(AiBoardsService, config)

export const createAnalyzedService = (config) =>
  createService(AnalyzedService, config)

export const createGrowthService = (config) =>
  createService(GrowthService, config)

export const createResourceLinkService = (config) =>
  createService(ResourceLinkService, config)

// Public, revocable share links for a file or a note (PUBLIC-SHARE-LINKS-1).
// Half its methods are UNAUTHENTICATED by design — see the service header.
export const createShareLinkService = (config) =>
  createService(ShareLinkService, config)

export const createAllocationRuleService = (config) =>
  createService(AllocationRuleService, config)

export const createSharedAssetService = (config) =>
  createService(SharedAssetService, config)

export const createCreditsService = (config) =>
  createService(CreditsService, config)

export const createCanvasLayoutService = (config) =>
  createService(CanvasLayoutService, config)

// Entity refs + workspace search — see RefsService.js header.
export const createRefsService = (config) => createService(RefsService, config)

// Builds & Deploy — workspace-scoped /core/builds/* pipeline (GitHub App →
// Cloud Build/buildpacks → Cloud Run). Backs the /infra deployment canvas.
export const createBuildsService = (config) =>
  createService(BuildsService, config)

// Public storefront catalog service — see StorefrontService.js header.
export const createStorefrontService = (config) =>
  createService(StorefrontService, config)

// Party portal service — see PartyPortalService.js header.
export const createPartyPortalService = (config) =>
  createService(PartyPortalService, config)

// Public records service — see PublicCollectionService.js header.
export const createPublicCollectionService = (config) =>
  createService(PublicCollectionService, config)

// Public booking intake service — see PublicBookingService.js header.
export const createPublicBookingService = (config) =>
  createService(PublicBookingService, config)

// Meet service — guest waiting-room flow (anonymous) + host-side remote
// mute against /core/meet/* on the main server.
export const createMeetService = (config) => createService(MeetService, config)

// Calendar service — workspace-scoped calendar events against
// /core/calendar/events on the main server. Writes are owner/admin-gated
// server-side (calendar-agnostic-spec.md §7).
export const createCalendarService = (config) =>
  createService(CalendarService, config)

// Persona sessions ("view as <role>") — see PersonaService.js header for the
// full contract (server 886a9b27; tickets/sonnet.md PERSONA-4).
export const createPersonaService = (config) =>
  createService(PersonaService, config)

// Phase-1 spine factories — the polymorphic-spine surfaces every entity
// (shared + records) hangs on. See WORKSPACE_DATA_MODEL §7.
export const createProposedActionService = (config) =>
  createService(ProposedActionService, config)

export const createWorkflowService = (config) =>
  createService(WorkflowService, config)

export const createFieldDefService = (config) =>
  createService(FieldDefService, config)

export const createRecordCollectionService = (config) =>
  createService(RecordCollectionService, config)

// Phase-2 directory factories — the Party Directory surfaces (parties +
// their roles/relationships sub-resources, interactions, segments). See
// WORKSPACE_DATA_MODEL §5.
export const createPartyService = (config) =>
  createService(PartyService, config)

export const createInteractionService = (config) =>
  createService(InteractionService, config)

// CRM core factories (roadmap 1.1) — leads + deals.
export const createLeadService = (config) =>
  createService(LeadService, config)

export const createDealService = (config) =>
  createService(DealService, config)

export const createLeadSourceService = (config) =>
  createService(LeadSourceService, config)

export const createChannelService = (config) =>
  createService(ChannelService, config)

export const createCrmService = (config) =>
  createService(CrmService, config)

export const createSegmentService = (config) =>
  createService(SegmentService, config)

// Phase-3 commerce factories — the tenant-finance surfaces: catalog
// (products + prices), company-profile (workspace singleton), agreements,
// invoices (+ /issue + void-delete), transactions (+ allocation settlement).
// See WORKSPACE_DATA_MODEL §6.2/§6.3/§6.4.
export const createProductService = (config) =>
  createService(ProductService, config)

export const createPriceService = (config) =>
  createService(PriceService, config)

export const createCompanyProfileService = (config) =>
  createService(CompanyProfileService, config)

export const createAgreementService = (config) =>
  createService(AgreementService, config)

export const createInvoiceService = (config) =>
  createService(InvoiceService, config)

export const createTransactionService = (config) =>
  createService(TransactionService, config)

// §7 spine-capability factories — comments, attachments, watchers,
// activity-entries (read-only), tags. All keyed on entityRef { type, id };
// reached via sdk.execute('comments', …) like parties/workflows/invoices.
// See WORKSPACE_DATA_MODEL §7.3–§7.6/§6.9.
export const createCommentService = (config) =>
  createService(CommentService, config)

export const createAttachmentService = (config) =>
  createService(AttachmentService, config)

export const createWatcherService = (config) =>
  createService(WatcherService, config)

export const createActivityEntryService = (config) =>
  createService(ActivityEntryService, config)

export const createTagService = (config) => createService(TagService, config)

// External company-registry proxy (bellforge D2-1) — /core/registry/fr/*.
export const createRegistryService = (config) =>
  createService(RegistryService, config)

// Phase-4 scheduling factories — bookings (+ /confirm + cancel-delete),
// availability-rules (per-user freebusy), conversations (+ /messages sub-
// resource), recurrences (generic rrule scheduler). All Mongo-native; reached
// via sdk.execute('bookings', …) like parties/invoices/comments. See
// WORKSPACE_DATA_MODEL §6.5/§6.7/§6.8.
export const createBookingService = (config) =>
  createService(BookingService, config)

export const createAvailabilityRuleService = (config) =>
  createService(AvailabilityRuleService, config)

export const createConversationService = (config) =>
  createService(ConversationService, config)

export const createRecurrenceService = (config) =>
  createService(RecurrenceService, config)

// The built-in mail client — /core/mail/* on the main server. Reached via
// sdk.execute('mail.setup' | 'mail.accounts' | 'mail.threads' |
// 'mail.messages' | 'mail.drafts' | 'mail.outbox' | 'mail.admin', op) and
// sdk.getService('mail'). See MailService.js for the route + gate table.
export const createMailService = (config) => createService(MailService, config)

export {
  AuthService,
  CollabService,
  ProjectService,
  PlanService,
  SubscriptionService,
  FileService,
  PaymentService,
  DnsService,
  BranchService,
  PullRequestService,
  AdminService,
  ScreenshotService,
  TrackingService,
  WaitlistService,
  OnboardingResearchService,
  PublicOnboardingService,
  ImportsService,
  MetricsService,
  IntegrationService,
  FeatureFlagService,
  OrganizationService,
  WorkspaceService,
  BootService,
  McpConnectorService,
  VoiceService,
  WorkspaceProjectService,
  workspaceProjectBaseUrl,
  AiChatService,
  AiService,
  DocService,
  TicketService,
  FleetService,
  AssistantsService,
  AiBoardsService,
  AnalyzedService,
  GrowthService,
  ResourceLinkService,
  ShareLinkService,
  AllocationRuleService,
  SharedAssetService,
  CreditsService,
  CanvasLayoutService,
  RefsService,
  MeetService,
  CalendarService,
  PersonaService,
  PERSONA_TARGET_ROLES,
  BuildsService,
  ProposedActionService,
  WorkflowService,
  FieldDefService,
  RecordCollectionService,
  PartyService,
  InteractionService,
  SegmentService,
  LeadService,
  DealService,
  LeadSourceService,
  ChannelService,
  CrmService,
  ProductService,
  PriceService,
  CompanyProfileService,
  AgreementService,
  InvoiceService,
  TransactionService,
  CommentService,
  AttachmentService,
  WatcherService,
  ActivityEntryService,
  TagService,
  RegistryService,
  BookingService,
  AvailabilityRuleService,
  ConversationService,
  RecurrenceService,
  MailService,
  StorefrontService,
  PartyPortalService,
  PublicCollectionService,
  PublicBookingService
}
