package com.bysharon.ultronwidget;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.widget.RemoteViews;

/** A static widget. There is no background service, authentication cache or network polling. */
public final class UltronWidgetProvider extends AppWidgetProvider {
    static Intent browserIntent(UltronLinks.Destination destination) {
        return new Intent(Intent.ACTION_VIEW, Uri.parse(destination.url()))
                .addCategory(Intent.CATEGORY_BROWSABLE)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }

    private static PendingIntent launch(Context context, UltronLinks.Destination destination) {
        return PendingIntent.getActivity(context, destination.ordinal(),
                browserIntent(destination), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    @Override public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        for (int widgetId : appWidgetIds) update(context, manager, widgetId);
    }

    @Override public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager,
                                                    int widgetId, android.os.Bundle newOptions) {
        update(context, manager, widgetId);
    }

    private static void update(Context context, AppWidgetManager manager, int widgetId) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.ultron_widget);
        views.setOnClickPendingIntent(R.id.widget_brand, launch(context, UltronLinks.Destination.HOME));
        views.setOnClickPendingIntent(R.id.widget_ask, launch(context, UltronLinks.Destination.CHAT));
        views.setOnClickPendingIntent(R.id.widget_chat, launch(context, UltronLinks.Destination.CHAT));
        views.setOnClickPendingIntent(R.id.widget_research, launch(context, UltronLinks.Destination.RESEARCH));
        views.setOnClickPendingIntent(R.id.widget_create, launch(context, UltronLinks.Destination.CREATE));
        manager.updateAppWidget(widgetId, views);
    }
}
