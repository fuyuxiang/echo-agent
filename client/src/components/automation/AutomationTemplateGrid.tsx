/**
 * Automation templates share project card presentation and retain their
 * own prompt, schedule and creation action.
 */
import type { AutomationTemplate } from "./template-config";
import { describeSchedule } from "./schedule-utils";
import { TemplateCard } from "../TemplateCard";

export function AutomationTemplateGrid({
  sectionTitle,
  templates,
  onSelectTemplate,
}: {
  sectionTitle?: string;
  templates: AutomationTemplate[];
  onSelectTemplate: (template: AutomationTemplate) => void;
}) {
  return (
    <div className="atm-template-section atm-template-section--compact">
      {sectionTitle ? <div className="atm-section-title">{sectionTitle}</div> : null}
      <div className="atm-template-list template-grid">
        {templates.map((template) => (
          <TemplateCard
            key={template.id}
            icon={<template.Icon size="lg" />}
            title={template.title}
            description={template.content}
            metadata={<><span>{describeSchedule(template).replace("每个工作日", "周一至周五").replace("每周 周", "周")}</span><span>·</span><span>{template.sourceLabel}</span></>}
            onSelect={() => onSelectTemplate(template)}
          />
        ))}
      </div>
    </div>
  );
}
