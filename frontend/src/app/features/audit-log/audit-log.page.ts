import { DatePipe, TitleCasePipe } from '@angular/common';
import { Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import type { Role } from '../../core/api.service';
import { BusinessApi } from '../../core/business-api.service';

interface AuditEntry {
  id: string;
  actorId: string | null;
  actorName: string | null;
  actorRole: Role | null;
  area: 'SESSION' | 'ACCOUNT' | 'ORDER' | 'ARCHIVED_ORDER' | 'INVENTORY' | 'REQUEST';
  action: string;
  recordId: string | null;
  route: string | null;
  statusCode: number | null;
  occurredAt: string;
}

const emptyFilters = { from: '', to: '', user: '', action: '' };

@Component({
  selector: 'app-audit-log',
  imports: [DatePipe, TitleCasePipe, FormsModule, RouterLink],
  styleUrls: ['../../shared/business.scss'],
  template: `
    <section class="business">
      <header class="bar">
        <div>
          <h2>{{ access ? 'Access log' : 'Audit log' }}</h2>
          <p>{{ access ? 'Sign-ins, sign-outs, and permission denials.' : 'Changes to orders, inventory, accounts, and other business records.' }}</p>
        </div>
        <button type="button" (click)="load()" [disabled]="loading()">Refresh</button>
      </header>
      <form class="panel filters" (ngSubmit)="applyFilters()" aria-label="Log filters">
        <div class="fields">
          <label>From date <input type="date" name="from" [(ngModel)]="filters.from" min="2000-01-01" max="2100-12-31" /></label>
          <label>To date <input type="date" name="to" [(ngModel)]="filters.to" min="2000-01-01" max="2100-12-31" /></label>
          <label>User <input name="user" [(ngModel)]="filters.user" maxlength="160" placeholder="Name, ID, or Customer #12" /></label>
          <label>Action <input name="action" [(ngModel)]="filters.action" maxlength="80" [placeholder]="access ? 'e.g. Signed in' : 'e.g. Approved'" /></label>
        </div>
        <div class="actions">
          <button class="primary" type="submit" [disabled]="loading()">Apply filters</button>
          <button type="button" (click)="clearFilters()" [disabled]="loading()">Clear</button>
        </div>
      </form>

      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      @if (loading() && !entries().length) {
        <p role="status">Loading activity…</p>
      } @else if (!entries().length && !error()) {
        <p class="panel">No entries match these filters.</p>
      } @else if (entries().length) {
        <div class="panel table-wrap" role="region" [attr.aria-label]="access ? 'Account access' : 'Business activity'" tabindex="0">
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
                  <td>
                    <strong>{{ entry.actorName ?? 'Unverified' }}</strong>
                    @if (entry.actorRole) { <small>{{ entry.actorRole | titlecase }} · #{{ entry.actorId }}</small> }
                  </td>
                  <td>{{ actionLabel(entry) }}</td>
                  <td>
                    @switch (entry.area) {
                      @case ('ORDER') { <a [routerLink]="['/orders', entry.recordId]">Order #{{ entry.recordId }}</a> }
                      @case ('ARCHIVED_ORDER') { Order #{{ entry.recordId }} <small>Deleted order</small> }
                      @case ('INVENTORY') { Product #{{ entry.recordId }} }
                      @case ('ACCOUNT') { Account }
                      @default {
                        {{ entry.route ?? 'Account session' }}
                        @if (entry.statusCode !== null) { <small>HTTP {{ entry.statusCode }}</small> }
                      }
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
    .filters .fields { margin: 0 0 16px; }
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
  private readonly log = inject(ActivatedRoute).snapshot.data['log'] as 'access-log' | 'audit-log';
  readonly access = this.log === 'access-log';
  filters = { ...emptyFilters };
  private appliedFilters: Record<string, string> = {};
  readonly entries = signal<AuditEntry[]>([]);
  readonly nextCursor = signal<string | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');

  constructor() {
    this.load();
  }

  applyFilters(): void {
    if (this.loading()) return;
    if (this.filters.from && this.filters.to && this.filters.from > this.filters.to) {
      this.error.set('From date must be on or before To date.');
      return;
    }
    this.appliedFilters = Object.fromEntries(
      Object.entries(this.filters).map(([key, value]) => [key, value.trim()]).filter(([, value]) => value),
    );
    this.entries.set([]);
    this.nextCursor.set(null);
    this.load();
  }

  clearFilters(): void {
    this.filters = { ...emptyFilters };
    this.applyFilters();
  }

  load(before?: string): void {
    if (this.loading()) return;
    this.loading.set(true);
    this.error.set('');
    const query = before ? { ...this.appliedFilters, before } : this.appliedFilters;
    this.api.get<AuditEntry[]>(this.log, query).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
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
