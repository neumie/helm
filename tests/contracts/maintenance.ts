import type * as Desktop from '../../app/src/shared-helm.js'
import type * as Widget from '../../extension/src/api.js'
// Compile-time producer/consumer compatibility. No runtime daemon/app imports.
import type {
	DashboardItem,
	DashboardPlan,
	GithubIssueLink,
	OkenaWorkspacePreview,
	PlanArtifact,
} from '../../src/items/contract.js'
import type { PlanningResult } from '../../src/plan/application.js'
import type * as Signals from '../../src/signals/contract.js'
import type * as Topics from '../../src/topics/contract.js'

type Assert<T extends true> = T
type Compatible<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
export type PlanDesktop = Assert<Compatible<DashboardPlan, Desktop.DashboardPlan>>
export type PlanWidget = Assert<Compatible<DashboardPlan, Widget.DashboardPlan>>
export type PlanningDesktop = Assert<Compatible<PlanningResult, Desktop.PlanInfo>>
export type PlanningWidget = Assert<Compatible<PlanningResult, Widget.PlanInfo>>
export type ArtifactDesktop = Assert<Compatible<PlanArtifact, Desktop.PlanArtifact>>
export type OkenaDesktop = Assert<Compatible<OkenaWorkspacePreview, Desktop.OkenaWorkspacePreview>>
export type DetailDesktop = Assert<
	Compatible<
		Pick<DashboardItem, 'planArtifacts' | 'okenaWorkspace' | 'knowledgeDeliveries' | 'knowledgeRecovery'>,
		Pick<Desktop.DashboardItem, 'planArtifacts' | 'okenaWorkspace' | 'knowledgeDeliveries' | 'knowledgeRecovery'>
	>
>

export type GithubIssueDesktop = Assert<Compatible<GithubIssueLink, Desktop.GithubIssueLink>>
export type GithubIssueWidget = Assert<
	Compatible<Pick<GithubIssueLink, 'number' | 'url' | 'state'>, NonNullable<Widget.DashboardItem['githubIssue']>>
>

export type SignalThreadDesktop = Assert<Compatible<Signals.SignalThread, Desktop.SignalThread>>
export type SignalsSnapshotDesktop = Assert<Compatible<Signals.SignalsSnapshot, Desktop.SignalsSnapshot>>
export type SignalUpdateDesktop = Assert<Compatible<Signals.SignalUpdate, Desktop.SignalUpdate>>
export type SignalRoutedDesktop = Assert<Compatible<Signals.SignalRouted, Desktop.SignalRouted>>
export type SignalFilteredPageDesktop = Assert<Compatible<Signals.SignalFilteredPage, Desktop.SignalFilteredPage>>
export type SignalIncludeResultDesktop = Assert<Compatible<Signals.SignalIncludeResult, Desktop.SignalIncludeResult>>
export type SignalMuteResultDesktop = Assert<Compatible<Signals.SignalMuteResult, Desktop.SignalMuteResult>>
export type SignalReplyDesktop = Assert<Compatible<Signals.SignalReply, Desktop.SignalReply>>
export type SignalAnsweredDesktop = Assert<Compatible<Signals.SignalAnswered, Desktop.SignalAnswered>>
export type SignalReplyClaimDesktop = Assert<Compatible<Signals.SignalReplyClaim, Desktop.SignalReplyClaim>>

export type TopicDetailDesktop = Assert<Compatible<Topics.TopicDetail, Desktop.TopicDetail>>
export type TopicsSnapshotDesktop = Assert<Compatible<Topics.TopicsSnapshot, Desktop.TopicsSnapshot>>
export type TopicQuestionDesktop = Assert<Compatible<Topics.TopicQuestion, Desktop.TopicQuestion>>
export type TopicDecisionDesktop = Assert<Compatible<Topics.TopicDecision, Desktop.TopicDecision>>
export type TopicFindResultDesktop = Assert<Compatible<Topics.TopicFindResult, Desktop.TopicFindResult>>
export type TopicVisualDesktop = Assert<Compatible<Topics.TopicVisual, Desktop.TopicVisual>>
export type TopicVisualImageDesktop = Assert<Compatible<Topics.TopicVisualImage, Desktop.TopicVisualImage>>
export type TopicVisualKindDesktop = Assert<Compatible<Topics.TopicVisualKind, Desktop.TopicVisualKind>>
export type TopicImageTypeDesktop = Assert<Compatible<Topics.TopicImageType, Desktop.TopicImageType>>
