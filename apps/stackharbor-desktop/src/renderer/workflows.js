'use strict';

const workflowTools = (() => {
  function validate(steps, roles) {
    if (!Array.isArray(steps) || !steps.length || steps.length > 12) throw new Error('工作流需要 1 至 12 步。');
    const ids = new Map();
    for (const step of steps) {
      if (!/^[A-Za-z][\w-]{0,63}$/.test(step.stepId || '') || ids.has(step.stepId)) throw new Error('步骤标识重复或无效。');
      if (!roles.some(role => role.id === step.roleId)) throw new Error('请为每一步选择当前项目已授权的角色。');
      if (!step.title?.trim() || !step.prompt?.trim() || step.title.length > 200 || step.prompt.length > 20000) {
        throw new Error('每步需要标题与指令，分别最多 200 字和 2 万字。');
      }
      ids.set(step.stepId, step);
    }
    const visiting = new Set(), visited = new Set();
    function visit(id) {
      if (visited.has(id)) return;
      if (visiting.has(id)) throw new Error('步骤之间存在循环依赖，请调整前置关系。');
      if (!ids.has(id)) throw new Error('引用的前置步骤不存在。');
      visiting.add(id);
      for (const parent of ids.get(id).dependsOn) visit(parent);
      visiting.delete(id);
      visited.add(id);
    }
    for (const id of ids.keys()) visit(id);
    return steps;
  }

  function materialize(steps, goal) {
    return steps.map(step => {
      const parts = step.prompt.split('{{任务目标}}');
      if (parts.length > 1 && !goal.trim()) throw new Error('请填写具体任务目标。');
      if (step.prompt.length + (parts.length - 1) * (goal.length - 8) > 20000) throw new Error('展开目标后步骤指令超过 2 万字。');
      return { ...step, prompt: parts.join(goal), dependsOn: [...step.dependsOn] };
    });
  }
  return { validate, materialize };
})();

if (typeof module !== 'undefined') module.exports = workflowTools;
