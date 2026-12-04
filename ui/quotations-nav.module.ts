// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { NgModule } from '@angular/core';
import { SharedModule, addNavMenuItem, registerDashboardWidget } from '@vendure/admin-ui/core';

/**
 * Registers the "Quotations" entry in the admin nav under Sales —
 * quoting lives where orders live — and the Quotations dashboard widget
 * (Dashboard → Add widget → Quotations).
 */
@NgModule({
    imports: [SharedModule],
    providers: [
        addNavMenuItem(
            {
                id: 'hulo-quotations',
                label: 'Quotations',
                routerLink: ['/extensions/quotations'],
                icon: 'file-group',
                requiresPermission: 'ReadSettings',
            },
            'sales',
        ),
        registerDashboardWidget('hulo-vendure-plugin-quotations', {
            title: 'Quotations',
            supportedWidths: [4, 6, 8],
            requiresPermissions: ['ReadSettings'],
            loadComponent: () => import('./components/quotations-widget.component').then(m => m.QuotationsWidgetComponent),
        }),
    ],
})
export class QuotationsNavModule {}
