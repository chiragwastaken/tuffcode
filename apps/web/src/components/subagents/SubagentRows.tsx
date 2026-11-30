import { StatusDot, cn, focusRing } from '@tuffcode/ui';
import { ChevronRight, ExternalLink, Layers, Square } from 'lucide-react';
import { subagentGroupLabel, type SubagentItem } from '../thread/grouping';
import {
  SUBAGENT_STATUS_LABEL,
  SUBAGENT_STATUS_TONE,
  SUBAGENT_TYPE_ICON,
  SUBAGENT_TYPE_LABEL,
  isLiveSubagentStatus,
} from './subagent-model';

const ROW_BUTTON_CLASS =
  'inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-2xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-accent hover:text-foreground';

export interface SubagentRowProps {
  child: SubagentItem;
  onOpen(childId: string): void;
  onStop(childId: string): void;
}

/**
 * One child inside the timeline: its role, task, status, and the controls that act
 * on it. Open shows the child pane; Stop is offered only while the child is live.
 */
export function SubagentRow({ child, onOpen, onStop }: SubagentRowProps) {
  const Icon = SUBAGENT_TYPE_ICON[child.type];
  const live = isLiveSubagentStatus(child.status);
  const task = child.task.trim();
  const role = SUBAGENT_TYPE_LABEL[child.type];

  return (
    <div
      data-testid="subagent-row"
      data-child-id={child.childId}
      data-status={child.status}
      className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2 py-1.5"
    >
      <Icon
        aria-hidden="true"
        strokeWidth={1.75}
        className="size-3.5 shrink-0 text-muted-foreground"
      />
      <span className="shrink-0 text-2xs font-medium text-foreground">{role}</span>
      <StatusDot status={SUBAGENT_STATUS_TONE[child.status]} />
      <span data-testid="subagent-row-status" className="shrink-0 text-2xs text-muted-foreground">
        {SUBAGENT_STATUS_LABEL[child.status]}
      </span>
      <span
        title={task.length > 0 ? task : role}
        className="min-w-0 flex-1 truncate text-2xs text-muted-foreground"
      >
        {task.length > 0 ? task : 'No task recorded'}
      </span>
      <button
        type="button"
        data-testid="subagent-row-open"
        aria-label={`Open ${role} subagent`}
        onClick={() => onOpen(child.childId)}
        className={cn(ROW_BUTTON_CLASS, focusRing)}
      >
        <ExternalLink aria-hidden="true" strokeWidth={1.75} className="size-3" />
        Open
      </button>
      {live ? (
        <button
          type="button"
          data-testid="subagent-row-stop"
          aria-label={`Stop ${role} subagent`}
          onClick={() => onStop(child.childId)}
          className={cn(ROW_BUTTON_CLASS, focusRing)}
        >
          <Square aria-hidden="true" strokeWidth={1.75} className="size-3" />
          Stop
        </button>
      ) : null}
    </div>
  );
}

export interface SubagentGroupRowProps {
  children: readonly SubagentItem[];
  open: boolean;
  onToggle(): void;
  onOpen(childId: string): void;
  onStop(childId: string): void;
}

/**
 * The live children folded into one row below the last settled child. The row is
 * the disclosure control both ways: collapsed it reads "N subagents", expanded it
 * lists every live child inline and reads as the collapse control.
 */
export function SubagentGroupRow({
  children,
  open,
  onToggle,
  onOpen,
  onStop,
}: SubagentGroupRowProps) {
  if (children.length === 0) return null;
  const roles = children.map((child) => SUBAGENT_TYPE_LABEL[child.type]).join(', ');
  const label = subagentGroupLabel(children.length);

  return (
    <div
      data-testid="subagent-group-row"
      data-count={children.length}
      data-expanded={open ? 'true' : 'false'}
      className="rounded-md"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${open ? 'Hide' : 'Show'} ${label}: ${roles}`}
        title={roles}
        onClick={onToggle}
        className={cn(
          'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-accent',
          focusRing,
        )}
      >
        <Layers aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />
        <span data-testid="subagent-group-label" className="shrink-0 font-medium">
          {label}
        </span>
        <ChevronRight
          aria-hidden="true"
          strokeWidth={1.75}
          className={cn(
            'ml-auto size-3.5 shrink-0 transition-transform duration-150',
            open && 'rotate-90',
          )}
        />
      </button>
      {open ? (
        <div
          data-testid="subagent-group-body"
          className="mt-0.5 flex flex-col gap-1.5 border-l border-border/60 pl-2"
        >
          {children.map((child) => (
            <SubagentRow key={child.childId} child={child} onOpen={onOpen} onStop={onStop} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
