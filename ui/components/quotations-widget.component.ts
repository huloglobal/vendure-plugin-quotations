// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Component, OnInit, ChangeDetectorRef, ChangeDetectionStrategy } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { SharedModule } from '@vendure/admin-ui/core';

/**
 * Dashboard widget: three headline figures for the last 7 days, the
 * licence notice when one applies, and a link into the Quotations page.
 * Reads GET /quotations/widget with the admin session, like the main page.
 */
@Component({
    selector: 'hulo-quotations-widget',
    standalone: true,
    imports: [SharedModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <div class="qw">
            <div class="qw-stats" *ngIf="data; else loading">
                <div class="qw-stat" *ngFor="let s of data.stats">
                    <div class="qw-num">{{ s.value }}</div>
                    <div class="qw-label">{{ s.label }}</div>
                </div>
            </div>
            <ng-template #loading><p class="qw-hint">{{ error || 'Loading…' }}</p></ng-template>
            <div class="qw-notice" *ngIf="data?.notice?.message">{{ data.notice.message }}</div>
            <div class="qw-foot">
                <span class="qw-hint">Last 7 days</span>
                <a [routerLink]="[data?.route || '/extensions/quotations']" class="qw-link">Open Quotations →</a>
            </div>
        </div>
    `,
    styles: [`
        .qw { display:flex; flex-direction:column; gap:12px; min-height:120px; }
        .qw-stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(110px,1fr)); gap:12px; }
        .qw-stat { padding:10px 12px; border-radius:10px; background:var(--color-component-bg-200,#f2f3f5); }
        .qw-num { font-size:24px; font-weight:700; font-variant-numeric:tabular-nums; color:var(--color-text-100,#0f172a); }
        .qw-label { font-size:11px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:var(--color-text-300,#5d6470); margin-top:2px; }
        .qw-notice { padding:8px 12px; border-radius:8px; font-size:12.5px; line-height:1.45; background:#fffbeb; border:1px solid #fcd34d; border-left:4px solid #f59e0b; color:#92400e; }
        .qw-foot { display:flex; justify-content:space-between; align-items:center; margin-top:auto; }
        .qw-hint { font-size:12px; color:var(--color-text-300,#5d6470); margin:0; }
        .qw-link { font-size:13px; font-weight:600; text-decoration:none; }
    `],
})
export class QuotationsWidgetComponent implements OnInit {
    data: any = null;
    error = '';

    constructor(private http: HttpClient, private cdr: ChangeDetectorRef) {}

    ngOnInit() {
        this.http.get<any>('/quotations/widget').subscribe({
            next: d => { this.data = d; this.cdr.markForCheck(); },
            error: e => { this.error = e?.status === 403 ? 'No permission to read Quotations' : 'Could not load Quotations'; this.cdr.markForCheck(); },
        });
    }
}
