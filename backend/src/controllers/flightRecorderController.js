import workspaceService from '../services/workspaceService.js';
import flightRecorderService from '../services/flightRecorderService.js';

export const getWorkspaceEvents = async (req, res) => {
  try {
    const { id: workspaceId } = req.params;

    // Validate workspace ID before accessing its activity log.
    if (
      typeof workspaceId !== 'string' ||
      !/^ws-[a-zA-Z0-9-]+$/.test(workspaceId)
    ) {
      return res.status(400).json({
        success: false,
        message: 'Invalid workspace ID.',
      });
    }
    const workspace = await workspaceService.getWorkspace(workspaceId);

    if (!workspace || workspace.type !== 'professional') {
      return res.status(403).json({
        success: false,
        message: 'Flight Recorder is available only in Professional Workspaces.',
      });
    }
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), 1000)
      : 100;

    const events = await flightRecorderService.getEvents(
      workspaceId,
      limit
    );

    return res.status(200).json({
      success: true,
      workspaceId,
      count: events.length,
      events,
    });
  } catch (error) {
    console.error('[Flight Recorder API]', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to retrieve workspace activity.',
    });
  }
};
