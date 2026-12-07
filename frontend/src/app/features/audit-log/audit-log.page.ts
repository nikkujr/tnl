import { DatePipe, TitleCasePipe } from '@angular/common';
import { Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import type { Role } from '../../core/api.service';
import { BusinessApi } from '../../core/business-api.service';

interface AuditEntry {
  id: string;
  actorId: string;
  actorName: string;
  actorRole: Role;
  area: 'SESSION' | 'ORDER' | 'INVENTORY' | 'REQUEST';
  action: string;
  recordId: string | null;
  route: string | null;
  statusCode: number | null;
  occurredAt: string;
}

@Component({
  selector: 'app-audit-log',
  imports: [DatePipe, TitleCasePipe, RouterLink],
  styleUrls: ['../../shared/business.scss'],
  template: `
    <section class="business">
      <header class="bar">
        <div>
          <h2>Audit log</h2>
          <p>Sign-ins, sign-outs, and activity across staff and customer accounts.</p>
        </div>
        <button type="button" (click)="load()" [disabled]="loading()">Refresh</button>
      </header>

      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      @if (loading() && !entries().length) {
        <p role="status">Loading activity…</p>
      } @else if (!entries().length && !error()) {
        <p class="panel">No activity recorded yet.</p>
      } @else if (entries().length) {
        <div class="panel table-wrap" role="region" aria-label="User activity" tabindex="0">
          <table>
            <thead>
              <tr>
                <th scope="col">Time (PHT)</th>
                <th scope="col">User</th>
                <th scope="col">Activity</th>
                <th scope="col">Record</th>
              </tr>
            </thead>
            <tbody>
              @for (entry of entries(); track entry.id) {
                <tr>
                  <td>{{ entry.occurredAt | date: 'MMM d, y, h:mm a' : '+0800' }}</td>
                  <td><strong>{{ entry.actorName }}</strong><small>{{ entry.actorRole | titlecase }} · #{{ entry.actorId }}</small></td>
                  <td>{{ actionLabel(entry) }}</td>
                  <td>
                    @switch (entry.area) {
                      @case ('ORDER') { <a [routerLink]="['/orders', entry.recordId]">Order #{{ entry.recordId }}</a> }
                      @case ('INVENTORY') { Product #{{ entry.recordId }} }
                      @case ('REQUEST') { {{ entry.route }} <small>HTTP {{ entry.statusCode }}</small> }
                      @default { Account session }
                    }
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        @if (nextCursor(); as cursor) {
          <button type="button" (click)="load(cursor)" [disabled]="loading()">
            {{ loading() ? 'Loading activity…' : 'Load older activity' }}
          </button>
        }
      }
    </section>
  `,
  styles: [`
    .panel.table-wrap { overflow-x: auto; padding: 0; }
    table { width: 100%; min-width: 36rem; border-collapse: collapse; font-size: 14px; text-align: left; }
    th, td { padding: .875rem 1rem; border-bottom: 1px solid var(--line, #d8d4e4); vertical-align: top; }
    th { color: var(--muted, #576678); font-size: 12px; }
    tbody tr:last-child td { border-bottom: 0; }
    a { color: var(--green, #465fff); }
  `],
})
export class AuditLogPage {
  private readonly api = inject(BusinessApi);
  private readonly destroyRef = inject(DestroyRef);
  readonly entries = signal<AuditEntry[]>([]);
  readonly nextCursor = signal<string | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');

  constructor() {
    this.load();
  }

  load(before?: string): void {
    if (this.loading()) return;
    this.loading.set(true);
    this.error.set('');
    this.api.get<AuditEntry[]>('audit-log', before ? { before } : {}).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: ({ data, nextCursor }) => {
        this.entries.update(entries => before ? [...entries, ...data] : data);
        this.nextCursor.set(nextCursor ?? null);
        this.loading.set(false);
      },
      error: () => {
        this.error.set('Unable to load activity. Try refreshing.');
        this.loading.set(false);
      },
    });
  }

  actionLabel(entry: AuditEntry): string {
    if (entry.area === 'REQUEST') return entry.action;
    if (entry.area === 'INVENTORY') {
      const labels: Record<string, string> = {
        ADD: 'Stock added', DEDUCT: 'Stock deducted', RESERVE: 'Stock reserved', RELEASE: 'Stock released',
      };
      return labels[entry.action] ?? entry.action;
    }
    const label = entry.action.toLowerCase().replaceAll('_', ' ');
    return label.charAt(0).toUpperCase() + label.slice(1);
  }
}
