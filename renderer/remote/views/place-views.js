'use strict';

// Every screen beside the chats, the team's conversations and Settings (row 277), and the places the PC-name pill lists
// for them. app.js names this one file.
const { CODE_VIEWS, filesPlace } = require('./code-views');
const { fullOn } = require('./files-parts');
const { createMemoryView } = require('./memory-view');
const { createUsageView } = require('./usage-view');
const { createHomeView } = require('./home-view');
const { createCalendarView } = require('./calendar-view');
const { createBoardsView } = require('./boards-view');
const { createBoardView } = require('./board-view');
const { createTeamPeopleView } = require('./team-people-view');
const { createTeamProjectsView } = require('./team-projects-view');
const { createTeamProjectView } = require('./team-project-view');
const { createTeamProjectPeopleView } = require('./team-project-people-view');
const { createTeamRulesView } = require('./team-rules-view');
const { createTeamTicketsView } = require('./team-tickets-view');
const { createTeamTicketView } = require('./team-ticket-view');
const { RUN_VIEWS } = require('./run-jenny');

const PLACE_VIEWS = Object.freeze({
  ...RUN_VIEWS,
  ...CODE_VIEWS,
  memory: createMemoryView,
  usage: createUsageView,
  home: createHomeView,
  calendar: createCalendarView,
  boards: createBoardsView,
  board: createBoardView,
  'team-people': createTeamPeopleView,
  'team-projects': createTeamProjectsView,
  'team-project': createTeamProjectView,
  'team-project-people': createTeamProjectPeopleView,
  'team-rules': createTeamRulesView,
  'team-tickets': createTeamTicketsView,
  'team-ticket': createTeamTicketView,
});

// Grey without Full control, and it says so: a place is never hidden.
function workPlaces(state, jt) {
  const off = !fullOn(state);
  const value = off ? jt('remote.pwa.places.needsFull', 'Needs Full control') : '';
  return [
    { name: 'home', label: jt('remote.pwa.places.home', 'Home'), value, off },
    filesPlace(state, jt),
    { name: 'boards', label: jt('remote.pwa.places.boards', 'Boards'), value, off },
  ];
}

module.exports = { PLACE_VIEWS, workPlaces };
